import { orderMods, translate } from './packages.mjs'

export function mainMenu(info, disabled = [], playing = false) {
  const games = info.mods.map((m) => {
    try {
      orderMods(info.mods, m.id, disabled)
      return m
    } catch (e) {
      return { ...m, reason: e.message }
    }
  })
  const available = info.engine ? games.filter((m) => !m.reason) : []
  const actions = [
    ...(playing ? [['resume', '继续游戏']] : []),
    ['start', '开始游戏', !available.length],
    ['load', '读取存档', !available.length],
    ['settings', '游戏设置'],
    ['mods', 'MOD 管理'],
    ...(info.editor ? [['editor', '地图编辑器']] : []),
  ]
  const languages = [...new Set(['zh', 'en', ...available.flatMap((m) => m.locales ?? [])])]
  return { actions, available, games, languages, slots: [1, 2, 3] }
}

// A map can deliberately specify a different protagonist by using a sprite
// outside this wardrobe. The last choice persists for the next compatible map.
export function createWardrobe(map, world, atlas, t = (s) => s) {
  const base = map.player.sprite
  const options = Object.entries(map.outfits ?? {})
    .filter(([sprite]) => Object.hasOwn(atlas, sprite))
    .map(([sprite, title]) => ({ sprite, title: t(title) }))
  const valid = (key) => options.some((option) => option.sprite === key)
  if (!valid(base) || options.length < 2) return null
  return {
    name: t(map.player.name),
    options,
    get current() {
      return valid(world.outfit) ? world.outfit : base
    },
    equip(sprite) {
      if (!valid(sprite)) return false
      world.outfit = sprite
      return true
    },
  }
}

function completedSteps(quest, count, t) {
  return quest.steps.slice(0, count ?? 0).map((step, i) => ({
    title: t(step.title ?? step.action ?? quest.title),
    detail: t(step.text),
    progress: step.progress,
    count: i + 1,
    total: quest.steps.length,
    done: true,
  }))
}

// Archived steps leave the HUD but remain available in the journal.
export function taskJournal(data, world, locale) {
  const t = (key) => translate(data, locale, key)
  return Object.entries(data.quests ?? {})
    .filter(([key, quest]) => quest.steps?.length && world.progress[key] > 0)
    .map(([key, quest]) => ({
      title: t(quest.title),
      steps: completedSteps(quest, world.progress[key], t).reverse(),
    }))
    .reverse()
}

export function presentCampaign(data, campaign, map, locale, atlas) {
  const t = (key) => translate(data, locale, key)
  const quests = Object.entries(data.quests ?? {}).filter(([, q]) => q.steps?.length)
  return {
    get cue() {
      return campaign.currentCue()
    },
    get origins() {
      return campaign.world.sequence?.origins
    },
    get origin() {
      return campaign.world.sequence?.from
    },
    wardrobe: atlas && createWardrobe(map, campaign.world, atlas, t),
    present(state, elapsed = 0) {
      const result = campaign.hooks.present?.(state, campaign.world, data, map.mapId, elapsed) ?? {}
      for (const item of Object.values(result.overrides ?? {})) {
        if (item.sign) item.sign = { ...item.sign, lines: signLines(item.sign.lines) }
      }
      const current =
        quests.find(([id, q]) => (campaign.world.progress[id] ?? 0) < q.steps.length) ?? quests.at(-1)
      if (!current)
        return {
          task: { title: t(map.title), detail: t(map.description), count: 0, total: 0 },
          ...result,
        }
      const [id, q] = current
      const count = campaign.world.progress[id] ?? 0
      const goal = campaign.currentStep()
      const currentStep = q.steps[count]
      const step = !goal && currentStep?.waiting ? currentStep.waiting : currentStep
      if (goal) {
        result.overrides = {
          ...result.overrides,
          [goal.target]: {
            ...result.overrides?.[goal.target],
            marker: '!',
            prompt: t(goal.action || '互动'),
          },
        }
      }
      return {
        ...result,
        task: {
          chapter: t(map.taskChapter),
          title: t(step?.title ?? (step ? q.title : (q.endTitle ?? q.title))),
          progress: step?.progress,
          history: quests
            .filter(([, quest]) => !quest.archiveFlag || !campaign.world.flags[quest.archiveFlag])
            .flatMap(([key, quest]) => completedSteps(quest, campaign.world.progress[key], t)),
          hint: t(step?.hint),
          target: goal?.target,
          count,
          total: q.steps.length,
          done: count === q.steps.length,
          hidden: !!q.hideWhenDone && count === q.steps.length,
          detail: t(step?.text ?? q.done ?? '任务已完成'),
          ...result.task,
        },
      }
    },
  }
}
export function messages(data, events, lang) {
  return events
    .flatMap((e) => e.batch ?? [e])
    .map((e) => {
      const d = data.dialogues?.[e.dialogue]
      const t = (key) => translate(data, lang, key)
      return {
        ...e,
        speaker: t(d?.speaker || e.speaker),
        text: d ? (d.lines ?? []).map(t).join('\n') : t(e.text),
        sound: e.sound || (e.complete ? 'complete' : d || e.speaker ? 'talk' : undefined),
      }
    })
}

export function inventoryEntries(data, world, locale) {
  const t = (key) => translate(data, locale, key)
  return Object.entries(world.inventory)
    .filter(([, count]) => count > 0)
    .map(([id, count]) => {
      const item = data.items?.[id] ?? data.definitions?.[id] ?? {}
      const note = item.descriptionNotes?.find((entry) => world.flags?.[entry.flag])
      return {
        id,
        count,
        name: t(item.name ?? item.title ?? id),
        category: t(item.category ?? '随身物品'),
        description: note ? t(item.description) + t(note.text) : t(item.description),
        sprite: item.sprite,
      }
    })
}

export function taskProgress(task) {
  const p = Object.hasOwn(task, 'progress') ? task.progress : task
  return p?.total > 0 && Number.isFinite(p.count) ? p.count + ' / ' + p.total : ''
}

export function portraitFor(data, line) {
  const sheet = data.portraits
  const person = sheet?.cast?.[line.speaker]
  if (!person) return
  const col = Math.max(0, person.faces.indexOf(line.face))
  return { file: sheet.file, columns: sheet.columns, rows: sheet.rows, col, row: person.row }
}

export function countdownText(deadline, now = Date.now(), base = 60) {
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000))
  return [Math.floor(seconds / base ** 2), Math.floor(seconds / base) % base, seconds % base]
    .map((v) => String(v).padStart(2, '0'))
    .join(':')
}

export function signLines(lines, now = Date.now()) {
  return lines.map((line) => {
    if (!line.clock) return line
    const { deadline, lastSeen, base } = line.clock
    const limit =
      line.cap != null && lastSeen != null
        ? lastSeen + Math.floor(Math.max(0, deadline - lastSeen) * line.cap)
        : now
    return line.label + countdownText(deadline, Math.min(now, limit), base)
  })
}
