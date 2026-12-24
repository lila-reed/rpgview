// Works in a browser, Node or another host. No filesystem or DOM dependency.
export function orderMods(catalog, id, disabled = []) {
  const byId = new Map(catalog.map((m) => [m.id, m]))
  const result = [],
    path = new Set()
  function visit(key) {
    if (path.has(key)) throw Error('循环依赖：' + [...path, key].join(' → '))
    if (disabled.includes(key)) throw Error('MOD 已停用：' + key)
    const m = byId.get(key)
    if (!m) throw Error('缺少 MOD：' + key)
    if (result.includes(m)) return
    path.add(key)
    for (const base of m.requires ?? []) visit(base)
    path.delete(key)
    result.push(m)
  }
  visit(id)
  return result
}

export function merge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return structuredClone(patch)
  const out = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (['__proto__', 'prototype', 'constructor'].includes(k)) throw Error('无效字段 ' + k)
    if (v === null) delete out[k]
    else out[k] = merge(out[k], v)
  }
  return out
}

export function compose(layers) {
  let data = {}
  for (const layer of layers) {
    if (layer.assetsOnly) {
      // A blank map shares the base art and wardrobe, never its start triggers.
      const media = [
        'resources',
        'definitions',
        'outfits',
        'assetFolders',
        'audio',
        'portraits',
        'terrain',
      ]
      data = Object.fromEntries(media.filter((k) => data[k]).map((k) => [k, data[k]]))
      data.player = { sprite: data.outfits ? Object.keys(data.outfits)[0] : 'scout' }
    }
    const { patch, ...body } = layer
    data = merge(merge(data, body), patch ?? {})
  }
  return data
}

export function mapData(data, id) {
  const map = id === 'main' ? data : data.maps?.[id]
  if (!map?.tiles) throw Error('找不到地图 ' + id)
  const entities = (map.entities ?? []).map((item) => {
    const def = data.definitions?.[item.def]
    if (item.def && !def) throw Error('缺少物件定义 ' + item.def)
    return { ...def, ...item }
  })
  const audio = { ...data.audio, ...map.audio }
  return {
    ...data,
    ...map,
    id: data.id,
    mapId: id,
    audio,
    entities,
    player: { ...data.player, ...map.player },
    portals: map.portals ?? [],
    waterfalls: map.waterfalls ?? [],
    dynamic: !!map.dynamic,
  }
}

export function translate(data, lang, key) {
  if (typeof key !== 'string' || !key.startsWith('@')) return key ?? ''
  const item = data.strings?.[key.slice(1)]
  return item?.[lang] || item?.[data.locale] || item?.zh || key
}
