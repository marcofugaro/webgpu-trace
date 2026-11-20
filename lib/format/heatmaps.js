/**
 * The heatmaps capture.js saves, as the report previews them: each render pass's cost, ALU cost, non-ALU cost and
 * latency maps side by side, drawn by terminal-image in half blocks, which any terminal with colors shows.
 *
 *   const previews = await previewHeatmaps(heatmaps, { width: 112 }) // formatTrace's `heatmaps[i].preview`
 */
import sharp from 'sharp'
import terminalImage from 'terminal-image'

// the maps previewed, by their files' names, in order
export const PREVIEWED = ['cost', 'alu', 'non-alu', 'latency']
const MOST_PREVIEWS = 3 // the longest passes previewed; the rest keep only their files
const GAP = 2 // columns between maps
// gpudebug's colors: gray where a tile ran on a core it didn't sample, clear where a pixel cost nothing
const UNSAMPLED = [34, 34, 34]
const NOTHING = [17, 18, 20]

/**
 * A preview of each of the first MOST_PREVIEWS `heatmaps` (capture.js profileFrame's), `width` columns wide, as
 * `{ lines, captions }`: the maps' rows side by side, and each map's file name with the column it starts at. Null for a
 * pass without the maps.
 */
export async function previewHeatmaps(heatmaps, { width }) {
  const previews = []
  for (const { files } of heatmaps.slice(0, MOST_PREVIEWS)) {
    const maps = PREVIEWED.filter((name) => files[name])
    if (maps.length === 0) {
      previews.push(null)
      continue
    }
    const columns = Math.floor((width - GAP * (maps.length - 1)) / maps.length)
    const extent = await drawnExtent(files[maps[0]])
    const drawn = await Promise.all(maps.map((name) => draw(files[name], columns, extent)))
    const lines = drawn[0].map((_, row) => drawn.map((map) => map[row] ?? ' '.repeat(columns)).join(' '.repeat(GAP)))
    const captions = maps.map((name, i) => ({ name: `${name}.png`, at: i * (columns + GAP) }))
    previews.push({ lines, captions })
  }
  return previews
}

// The size of the part of the map in the PNG `file` that fragments ran over: gpudebug pads a pass's maps to whole
// tiles, and leaves the padding clear.
async function drawnExtent(file) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  let [width, height] = [0, 0]
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      if (data[(y * info.width + x) * 4 + 3] === 0) continue
      width = Math.max(width, x + 1)
      height = y + 1
    }
  }
  return width > 0 ? { width, height } : { width: info.width, height: info.height }
}

/**
 * The map in the PNG `file`, its top left `extent`, `columns` wide, as terminal-image's lines: a pixel a column and two
 * a row, each the mean of the sampled pixels it covers, so the tiles the replay didn't sample stay out of it, and gray
 * only where it covers none.
 */
async function draw(file, columns, extent) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const [width, height] = [Math.min(extent.width, info.width), Math.min(extent.height, info.height)]
  const rows = Math.max(1, Math.round((columns * height) / width / 2))
  const [outWidth, outHeight] = [columns, rows * 2]
  const sums = new Float64Array(outWidth * outHeight * 4)
  for (let y = 0; y < height; y++) {
    const row = Math.min(outHeight - 1, Math.floor((y * outHeight) / height)) * outWidth
    for (let x = 0; x < width; x++) {
      const i = (y * info.width + x) * 4
      const [r, g, b, a] = [data[i], data[i + 1], data[i + 2], data[i + 3]]
      if (a > 0 && r === UNSAMPLED[0] && g === UNSAMPLED[1] && b === UNSAMPLED[2]) continue
      const color = a > 0 ? [r, g, b] : NOTHING
      const o = (row + Math.min(outWidth - 1, Math.floor((x * outWidth) / width))) * 4
      sums[o] += color[0]
      sums[o + 1] += color[1]
      sums[o + 2] += color[2]
      sums[o + 3]++
    }
  }
  const pixels = Buffer.alloc(outWidth * outHeight * 3)
  for (let p = 0; p < outWidth * outHeight; p++) {
    const count = sums[p * 4 + 3]
    for (let c = 0; c < 3; c++) pixels[p * 3 + c] = count > 0 ? Math.round(sums[p * 4 + c] / count) : UNSAMPLED[c]
  }
  const png = await sharp(pixels, { raw: { width: outWidth, height: outHeight, channels: 3 } }).png().toBuffer()
  const image = await terminalImage.buffer(png, { width: columns, height: rows, preferNativeRender: false })
  return image.split('\n')
}
