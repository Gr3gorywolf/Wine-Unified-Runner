export type ChecksumAlgorithm = 'sha256' | 'sha512'

export interface DownloadOptions {
  hashAlgorithm?: ChecksumAlgorithm
  onProgress?: (progress: number) => void
  quiet?: boolean
}
