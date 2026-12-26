// Dialogue selects the speaker, a silent reaction selects the actor instance.
// Keep idle blinks deterministic, out of saved state and staggered between actors.
export function actorExpression(actor, frame, cue, now) {
  if (actor.expression) return actor.expression
  const speaker = frame.detail?.speaker
  if (!speaker) return
  if (cue?.reaction && cue.actor === (actor.player ? 'player' : actor.id) && cue.face)
    return cue.face
  if (cue?.speaker === speaker) return cue.face || 'calm'
  if (actor.pose) return
  let seed = 0
  for (const c of (actor.id ?? '') + speaker) seed = (seed * 31 + c.charCodeAt(0)) % 4093
  const phase = (now + seed) % (3990 + (seed % 1079))
  if (phase < 145) return phase < 37 || phase >= 103 ? 'half' : 'blink'
}

export function groundCommands(map, project) {
  const cells = []
  if (!map.dynamic) cells.push({ op: 'base', sprite: map.groundSprite ?? 'ground' })
  else
    map.tiles.forEach((row, y) =>
      [...row].forEach((tile, x) => {
        if (tile !== ' ')
          cells.push({
            op: 'cell',
            ...project({ x, y }),
            tile,
            color: map.terrain?.[tile]?.color,
            variant: (x * 13 + y * 7 + x * y) % 5,
          })
      }),
    )
  for (const p of map.portals ?? []) cells.push({ op: 'portal', ...project(p) })
  return cells
}

// Coordinates here are logical pixels relative to the middle of the grid.
const vectors = [
  [0, 1],
  [1, 1],
  [1, 0],
  [1, -1],
  [0, -1],
  [-1, -1],
  [-1, 0],
  [-1, 1],
]

export function createProjection(cols, rows, halfWidth = 32, halfHeight = 16, rise = 0) {
  const cx = (cols - 1) / 2,
    cy = (rows - 1) / 2
  return {
    project({ x, y }) {
      return {
        x: (x - cx - (y - cy)) * halfWidth,
        y: (x - cx + (y - cy)) * halfHeight - (x - cx) * rise,
      }
    },
    unproject({ x, y }) {
      const dx = (y + (x * halfHeight) / halfWidth) / (2 * halfHeight - rise)
      return { x: Math.round(cx + dx), y: Math.round(cy + dx - x / halfWidth) }
    },
  }
}

// Wall-mounted props can sit behind the cell containing their interaction point.
export function compareDepth(a, b) {
  return (a.pos.y + (a.sortOffset ?? 0)) - (b.pos.y + (b.sortOffset ?? 0)) ||
    Number(!!a.player) - Number(!!b.player)
}

// Fade a building as the focus passes behind its near corner. Both the game
// and the editor supply projected coordinates, including partial steps.
export function foregroundOpacity(layer, frame, focus) {
  if (!layer.fadeBehind || !frame) return 1
  const overlap = frame.width / 2 - Math.abs(layer.pos.x - focus.x)
  const depth = layer.pos.y + (layer.sortOffset ?? 0) - focus.y
  const amount = Math.max(0, Math.min(1, overlap / 64, depth / 30, (frame.foot - frame.top - depth) / 48))
  return 1 - amount * 0.72
}

export function createView(game, mod, manifest, atlas) {
  const { project, unproject } = createProjection(
    manifest.tiles[0].length,
    manifest.tiles.length,
    32,
    16,
    manifest.rise,
  )
  const visuals = new Map(manifest.entities.map((e) => [e.id, e]))
  const { player, entities } = game.state
  const events = []
  let motion = null,
    path = [],
    destination = null,
    pending = null,
    hitRegions = []
  const walking = new Map()
  const detours = new WeakMap()
  let nextStep = 0
  let stride = 0,
    queuedDirection = -1,
    heldDirection = -1

  function cancel() {
    pending = destination = null
    path = []
    queuedDirection = heldDirection = -1
  }

  function interact(id) {
    const result = game.interact(id)
    if (result.event) events.push(result.event)
    else if (!result.ok) events.push({ sound: 'blocked', text: '靠近有标记的目标再互动。' })
  }

  function action(id) {
    cancel()
    if (motion) pending = id ?? true
    else interact(id)
  }

  function hit(point, opaque) {
    for (let i = hitRegions.length - 1; i >= 0; i--) {
      const r = hitRegions[i]
      const x = Math.floor(point.x - r.x),
        y = Math.floor(point.y - r.y)
      if (
        x >= 0 &&
        y >= 0 &&
        x < r.w &&
        y < r.h &&
        (r.sx === undefined || !opaque || opaque(r.sx + x, r.sy + y))
      )
        return r.id
    }
    return null
  }

  function click(point, opaque) {
    const id = hit(point, opaque)
    navigate(id, unproject(point))
  }

  function navigate(id, cell) {
    cancel()
    const target = id ? entities.find((e) => e.id === id && e.active) : cell
    if (!target) return
    const route = game.routeTo(target, id ? 1 : 0)
    if (!route) {
      events.push({ sound: 'blocked', text: '这里无法到达。' })
      return
    }
    path = route
    destination = { x: target.x, y: target.y }
    pending = id
  }

  function steer(dx, dy, held = false, redirect = false) {
    const dir = vectors.findIndex(([x, y]) => x === dx && y === dy)
    // A held sample lives for one frame, including the frame a step ends.
    if (held) {
      heldDirection = dir
      return
    }
    if (dir !== -1 && (!redirect || queuedDirection >= 0)) {
      cancel()
      queuedDirection = dir
    }
  }

  function update(now, running) {
    if (mod.cue?.cancelRoute) cancel()
    const repeat = heldDirection
    heldDirection = -1
    let start = now
    if (motion && now >= motion.end) {
      // Keep the stride in phase across normal frame jitter, never catch up after a pause.
      start = Math.max(motion.end, now - 32)
      events.push(motion.event ?? { sound: 'step' })
      const stop = motion.event
      motion = null
      if (stop) {
        cancel()
        return
      }
    }
    // Pause a click route for dialogue at a waypoint and resume it on dismissal.
    if (motion || (mod.cue && !mod.cue.allowMove)) return
    // Re-plan only between steps. A walking target may have turned a corner,
    // or a scripted prop may have closed the next passage during dialogue.
    if (destination && repeat < 0 && queuedDirection < 0) {
      const target = pending && entities.find((e) => e.id === pending)
      if (pending && !target?.active) return cancel()
      if ((target && (target.x !== destination.x || target.y !== destination.y)) ||
          (path.length && !game.stepFrom(player, path[0])))
        navigate(pending, destination)
    }
    if (queuedDirection >= 0 || repeat >= 0 || path.length) {
      const dir = queuedDirection >= 0 ? queuedDirection : repeat >= 0 ? repeat : path.shift()
      queuedDirection = -1
      const from = project(player)
      const followers = new Map(
        entities.filter((e) => e.active && e.follow).map((e) => [e.id, project(e)]),
      )
      const task = destination && mod.present(game.state).task
      const pursuingGoal = pending && task?.target === pending
      const result = game.move(dir)
      // Scripted movement owns the animation and invalidates the remaining click route.
      if (mod.origins?.player || (mod.cue?.actor === 'player' && mod.origin)) {
        cancel()
        if (result.event) events.push(result.event)
        return
      }
      // A proximity trigger may already have satisfied a click-to-interact goal.
      if (pursuingGoal && mod.cue && mod.present(game.state).task.target !== pending) cancel()
      if (!result.ok) {
        cancel()
        return
      }
      for (const e of entities) {
        const before = followers.get(e.id)
        if (!before) continue
        const after = project(e)
        if (before.x === after.x && before.y === after.y) followers.delete(e.id)
      }
      // A time-sensitive task can offer the same sprint to touch players.
      const duration = (dir % 2 === 0 ? 210 : 155) * (running || task?.runOnClick ? 0.54 : 1)
      motion = {
        from,
        to: project(player),
        followers,
        start,
        end: start + duration,
        duration,
        event: result.event,
      }
      stride = 1 - stride
    } else {
      // Proximity objectives (e.g. intercepting a moving actor) can have a
      // navigation marker without a separate interaction at the destination.
      if (pending && (!destination || game.canInteract(entities.find((e) => e.id === pending))))
        interact(pending === true ? undefined : pending)
      pending = destination = null
    }
  }

  function frame(now, cursor = null, opaque = null, elapsed = 0, running = false) {
    update(now, running)
    if (now >= nextStep) {
      nextStep = now + 360
      const idle = entities.filter(
        (e) => e.active && (e.gather || (!mod.cue && (!e.solid || e.patrol) && (!e.follow || !motion))),
      )
      if (idle.length || !mod.cue) {
        const before = idle.map(project)
        game.stepActors?.(!!motion)
        idle.forEach((e, i) => {
          const from = before[i],
            end = project(e)
          if (from.x !== end.x || from.y !== end.y) {
            const duration = visuals.get(e.id)?.stepMs ?? 300
            walking.set(e.id, { from, start: now, duration, actor: e, x: e.x, y: e.y })
          }
        })
      }
    }
    for (const [id, step] of walking)
      if (
        now - step.start >= step.duration ||
        !step.actor.active || step.actor.x !== step.x || step.actor.y !== step.y ||
        motion?.followers.has(id) ||
        mod.cue?.actor === id ||
        mod.origins?.[id]
      )
        walking.delete(id)
    const {
      task,
      overrides = {},
      playerSprite,
      playerExpression,
      hidePlayer,
      loopEffect,
      lighting,
      trail = mod.cue?.trail,
      extras = [],
    } = mod.present(game.state, elapsed)
    const cue = mod.cue
    const fraction = Math.max(0, Math.min(1, elapsed / (cue?.ms || 1)))
    // Actors can share an entrance without being painted on top of one
    // another. They still reach their authored marks at the same cue end.
    const delay = (id) => cue?.entrances?.[id] ?? 0
    const origin = (id) => mod.origins?.[id] ?? (cue?.actor === id ? mod.origin : null)
    const moving = (id) => origin(id) && fraction < 1
    const heading = new Map()
    let movingIds
    const animated = (id, actor) => {
      const follower = motion?.followers.get(id)
      if (follower) {
        const end = project(actor)
        return {
          x: follower.x + (end.x - follower.x) * progress,
          y: follower.y + (end.y - follower.y) * progress,
        }
      }
      const walk = walking.get(id)
      if (walk) {
        const p = project(actor),
          f = (now - walk.start) / walk.duration
        return {
          x: walk.from.x + (p.x - walk.from.x) * f,
          y: walk.from.y + (p.y - walk.from.y) * f,
        }
      }
      if (!moving(id)) return project(actor)
      const from = origin(id)
      const wait = delay(id)
      const t = wait ? Math.max(0, (elapsed - wait) / Math.max(1, cue.ms - wait)) : fraction
      if (id === 'player' || visuals.get(id)?.character) {
        if (!detours.has(from)) {
          if (!movingIds) {
            movingIds = new Set(Object.keys(mod.origins ?? {}))
            if (mod.origin) movingIds.add(cue.actor)
          }
          detours.set(from, game.detour(from, actor, movingIds))
        }
        const points = detours.get(from)
        if (points) {
          const step = t * (points.length - 1)
          const i = Math.floor(step)
          const a = points[i], b = points[i + 1]
          heading.set(id, b.dir)
          return project({ x: a.x + (b.x - a.x) * (step - i), y: a.y + (b.y - a.y) * (step - i) })
        }
      }
      return project({
        x: from.x + (actor.x - from.x) * t,
        y: from.y + (actor.y - from.y) * t,
      })
    }
    const stridePose = (period = 125, wait = 0) => 1 + (Math.floor(Math.max(0, elapsed - wait) / period) % 2)
    const progress = motion ? (now - motion.start) / motion.duration : 0
    const stridePhase = Math.sin(progress * Math.PI)
    const hero = motion
      ? {
          x: motion.from.x + (motion.to.x - motion.from.x) * progress,
          y: motion.from.y + (motion.to.y - motion.from.y) * progress,
        }
      : animated('player', player)
    const actors = entities
      .filter((e) => e.active && (!delay(e.id) || elapsed >= delay(e.id)))
      .map((e) => ({
        ...visuals.get(e.id),
        ...e,
        ...overrides[e.id],
        entity: e,
        pos: animated(e.id, e),
        facing: heading.get(e.id) ?? overrides[e.id]?.facing ?? e.facing,
        pose: moving(e.id)
          ? stridePose(cue.strideMs, delay(e.id))
          : walking.has(e.id)
            ? 1 + Math.floor(((now - walking.get(e.id).start) * 2) / walking.get(e.id).duration)
            : motion?.followers.has(e.id) && stridePhase > 0.35
              ? 1 + stride
              : overrides[e.id]?.pose,
      }))
    for (const extra of extras) actors.push({ ...extra, pos: project(extra) })
    for (const layer of manifest.foreground ?? [])
      actors.push({ ...layer, noShadow: true, foreground: true, pos: project(layer) })
    if (!hidePlayer)
      actors.push({
        sprite: playerSprite ?? mod.wardrobe?.current ?? manifest.player.sprite,
        facing: heading.get('player') ?? player.facing,
        player: true,
        expression: playerExpression ?? manifest.player.expression,
        pos: hero,
        pose: moving('player')
          ? stridePose(cue.playerStrideMs ?? cue.strideMs)
          : stridePhase > 0.35
            ? 1 + stride
            : 0,
      })
    actors.sort(compareDepth)

    const subject = cue?.camera && actors.find((a) => a.id === cue.actor)
    let camera = hero
    if (subject) {
      const f = fraction * fraction * (3 - 2 * fraction)
      const mix = cue.camera === 'approach' ? f : cue.camera === 'return' ? 1 - f : 1
      camera = {
        x: hero.x + (subject.pos.x - hero.x) * mix,
        y: hero.y + (subject.pos.y - hero.y) * mix,
      }
    }
    const commands = []
    const emit = (op, props) => commands.push({ op, ...props })
    const blit = (key, p, facing = 0, pose = 0, alpha = 1, expression) => {
      const f = atlas[key]
      const snap = f.detail?.format !== 'rig-v1'
      const x = p.x - f.width / 2
      const y = p.y - f.foot
      const region = {
        sx: f.x + (facing % f.directions) * f.width,
        sy: f.y + (pose % (f.poses || 1)) * f.height,
        w: f.width,
        h: f.height,
        x: snap ? Math.round(x) : x,
        y: snap ? Math.round(y) : y,
        ...(expression && { expression }),
        alpha,
      }
      emit('sprite', region)
      return region
    }

    for (const c of groundCommands(manifest, project)) {
      if (c.op === 'base') blit(c.sprite, { x: 0, y: 0 })
      else commands.push(c)
    }
    // The lip of a fall follows one of the two front edges of its tile.
    for (const fall of manifest.waterfalls ?? []) {
      const p = project(fall)
      for (let i = 0; i < 14; i++) {
        const u = (i + 0.5) / 14
        const x = p.x + fall.side * u * 32
        const y = p.y + 19 - u * 16
        const flow = (now * 0.071 + 43 * i) % 100
        emit('streak', { x, y: y + flow, length: 3 + (i % 7), alpha: 0.57 * (1 - flow / 100) })
        if (i % 3 === 0)
          emit('spark', { x, y: y - 1, radius: 1 + Math.sin(i + now * 0.006), color: '#e6ffff' })
      }
    }
    for (const a of actors) {
      const f = atlas[a.sprite]
      if (a.noShadow) continue
      const radius = a.size?.[0] > 1 ? 73 : a.float ? 11 : Math.min(35, (f.foot - f.top) * 0.26)
      emit('shadow', { ...a.pos, radius })
    }
    const hovered = cursor && hit(cursor, opaque)
    const cell = cursor && unproject(cursor)
    if (!hidePlayer && (!cue || cue.allowMove) && cell && !hovered && game.passable(cell.x, cell.y))
      emit('tile', { ...project(cell), color: '#fff9c3' })
    if (destination && (!cue || cue.allowMove))
      emit('tile', { ...project(destination), color: '#72ffef' })

    hitRegions = []
    const badges = []
    let reaction
    for (const a of actors) {
      const f = atlas[a.sprite]
      const tall = f.foot - f.top
      const wave = a.float ? Math.sin(now * 0.003 + a.x * 1.4) : 0
      const p = { x: a.pos.x, y: a.pos.y - 4 * wave }
      const inFront =
        !a.player &&
        !a.foreground &&
        p.y + (a.sortOffset ?? 0) > hero.y &&
        p.y - hero.y < tall + 4 &&
        Math.abs(p.x - hero.x) < f.width * 0.33 &&
        !a.character &&
        !a.follow &&
        !a.prompt
      const alpha = a.foreground ? foregroundOpacity(a, f, hero) : inFront ? 0.43 : 1
      const center = { x: p.x, y: p.y - tall * 0.66 }
      if (a.light) emit('halo', { ...a.light, x: p.x + a.light.x, y: p.y + a.light.y })
      if (a.pool) emit('halo', { ...center, color: a.pool, radius: 86 })
      if (a.glow) emit('halo', { ...center, color: a.glow, radius: a.float ? 43 : 56 })
      const region = blit(a.sprite, p, a.facing, a.pose, alpha, actorExpression(a, f, cue, now))
      if (cue?.reaction && cue.actor === (a.player ? 'player' : a.id) && fraction < 1) {
        reaction = { x: p.x, y: p.y - tall, symbol: cue.reaction, fraction }
      }
      if (a.sign) emit('sign', { ...p, ...a.sign })
      if (a.player && lighting?.pendant) {
        const at = { x: p.x, y: p.y - 45 }
        const pulse = Math.sin(now * 0.004)
        emit('halo', {
          ...at,
          color: lighting.pendant,
          radius: (lighting.radius ?? 52) + pulse * 5,
        })
        emit('halo', { ...at, color: '#ff6449', radius: 12 + pulse })
        emit('spark', { ...at, color: '#ffe8b5', radius: 3 })
      }
      if (a.indicator) {
        const { x, y, color, radius } = a.indicator
        const point = { x: p.x + x, y: p.y + y, color }
        emit('halo', { ...point, radius })
        emit('spark', { ...point, radius: 3 })
      }
      const interactive = !cue && a.prompt && a.entity &&
        ((a.marker && a.id === task.target) || game.canInteract(a.entity))
      if (interactive) hitRegions.push({ ...region, id: a.id })
      if (a.glow) {
        emit('halo', { ...center, color: a.glow, radius: 24 })
        for (let i = 0; i < 4; i++) {
          const t = now * 0.0015 + i * 1.57
          emit('spark', {
            x: p.x + Math.cos(t) * 22,
            y: center.y + Math.sin(t * 1.5) * 23,
            radius: 1.7 + Math.cos(t * 2),
            color: '#fffac1',
          })
        }
      }
      if (!cue && (a.marker || a.player || (interactive && a.id === hovered))) {
        badges.push({
          op: 'badge',
          x: p.x,
          y: a.pos.y - tall - 13 + (a.marker ? 0 : 2 * Math.sin(now * 0.004)),
          aimY: p.y - tall / 2,
          id: interactive ? a.id : undefined,
          text: a.player ? 'player' : a.marker || '•',
          optional: !!a.optional,
          selected: a.id === hovered,
        })
      }
    }
    if (lighting?.aura && !hidePlayer) {
      emit('aura', { x: hero.x, y: hero.y - 46, color: lighting.aura, phase: now / 410 })
    }
    if (trail) {
      const target = actors.find((a) => a.id === trail.to)
      if (target)
        emit('trail', {
          x: hero.x,
          y: hero.y - 46,
          dx: target.pos.x - hero.x,
          dy: target.pos.y - hero.y,
          fraction,
          spread: trail.spread ?? 0,
          color: trail.color,
          length: trail.length,
        })
    }
    if (lighting || cue?.effect || cue?.display)
      emit('atmosphere', {
        ...hero,
        lighting,
        effect: cue?.effect,
        display: cue?.display ?? lighting?.display,
        fraction,
      })
    if (reaction && cue.effect !== 'black') emit('reaction', reaction)
    const nearby = game.nearby()
    const near = nearby.find((e) => e.id === task.target) ?? nearby[0]
    for (const b of badges) {
      if (b.id && !['•', '✓'].includes(b.text)) {
        b.action = overrides[b.id]?.prompt || visuals.get(b.id).prompt || '互动'
        b.key = near?.id === b.id && !motion ? 'F' : '点击'
      }
      if (b.id) hitRegions.push({ x: b.x - 12, y: b.y - 12, w: 24, h: 24, id: b.id })
      commands.push(b)
    }
    const prompt =
      near && !motion
        ? (overrides[near.id]?.prompt ?? near.prompt ?? visuals.get(near.id).prompt)
        : null
    if (!cue && prompt && !badges.some((b) => b.id === near.id && b.action)) {
      const actor = actors.find((a) => a.id === near.id)
      const sprite = atlas[actor.sprite]
      emit('badge', {
        x: actor.pos.x,
        y: actor.pos.y - sprite.foot + sprite.top - 4,
        aimY: actor.pos.y - (sprite.foot - sprite.top) / 2,
        id: near.id,
        key: 'F',
        action: prompt,
        optional: true,
        text: '',
      })
    }
    for (const event of events) {
      if (event.complete) event.sound ??= 'complete'
      else if (event.speaker) event.sound ??= 'talk'
    }
    return {
      commands,
      hero,
      camera,
      loopEffect,
      task,
      prompt,
      near: near?.id,
      interactive: !!hovered,
      events: events.splice(0),
    }
  }
  return {
    frame,
    click,
    navigate,
    steer,
    action,
    cancel,
    project,
    unproject,
    wardrobe: mod.wardrobe,
  }
}
