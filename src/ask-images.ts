export interface ImageLimits {
  maxImageBytes: number
  maxImagesPerMessage: number
  maxMessageImageBytes: number
  maxImagePixels: number
  maxImageDimension: number
  mediaTypes: readonly string[]
}
export interface ImageService {
  imageLimits: ImageLimits
  saveImage?(input: {mediaType: 'image/png'; name: string; data: Uint8Array}): Promise<{attachmentId: string}>
  validateImage(input: { mediaType: string; data: Uint8Array }): Promise<void>
}
export type ImagePart = { type: 'image'; mediaType: string; data: string; name?: string }

// Validate before creating a conversation. DSH decodes the raster and enforces
// actual dimensions, pixel count and declared format without persisting it.
export async function checkedImages(service: ImageService, input: unknown): Promise<ImagePart[]> {
  const l = service.imageLimits
  const invalid = () => new Error('图片无效或超过限制，请缩小选区')
  if (!Array.isArray(input) || !input.length || input.length > l.maxImagesPerMessage) throw invalid()
  const result: ImagePart[] = []
  let total = 0
  for (const image of input) {
    const { mediaType, data, name } = image ?? {}
    if (typeof mediaType !== 'string' || !l.mediaTypes.includes(mediaType) ||
        typeof data !== 'string' || !data.length || data.length > 4 * Math.ceil(l.maxImageBytes / 3) ||
        (name !== undefined && (typeof name !== 'string' || name.length > 160 || /[\\/\x00-\x1f]/.test(name)))) throw invalid()
    const bytes = Buffer.from(data, 'base64')
    total += bytes.length
    if (!bytes.length || bytes.length > l.maxImageBytes || total > l.maxMessageImageBytes ||
        bytes.toString('base64') !== data) throw invalid()
    await service.validateImage({ mediaType, data: bytes })
    result.push({ type: 'image', mediaType, data, ...(name ? { name } : {}) })
  }
  return result
}
