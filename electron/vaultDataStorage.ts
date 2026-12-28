import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'

export type VaultDataBucket = 'tasks' | 'ai-chats' | 'comments' | 'history' | 'vault-meta'

const ALLOWED_BUCKETS: Record<VaultDataBucket, string> = {
  tasks: 'tasks.json',
  'ai-chats': 'ai-chats.json',
  comments: 'comments.json',
  history: 'history.json',
  'vault-meta': 'vault-meta.json',
}

const queues = new Map<string, Promise<unknown>>()

async function getBucketFilePath(vaultPath: string, bucket: VaultDataBucket, createDir: boolean): Promise<string> {
  if (!vaultPath || !path.isAbsolute(vaultPath)) {
    throw new Error('Cofre inválido.')
  }
  const fileName = ALLOWED_BUCKETS[bucket]
  if (!fileName) {
    throw new Error(`Tipo de armazenamento do cofre inválido: ${String(bucket)}`)
  }

  const root = await fs.realpath(vaultPath)
  const pyriteDir = path.join(root, '.pyrite')

  if (createDir) {
    await fs.mkdir(pyriteDir, { recursive: true })
  }

  if (fsSync.existsSync(pyriteDir)) {
    const realDir = await fs.realpath(pyriteDir)
    if (path.dirname(realDir) !== root) {
      throw new Error('A pasta .pyrite deve residir estritamente dentro do cofre.')
    }
    return path.join(realDir, fileName)
  }

  return path.join(pyriteDir, fileName)
}

export async function readVaultData<T = unknown>(vaultPath: string, bucket: VaultDataBucket): Promise<T | null> {
  try {
    const file = await getBucketFilePath(vaultPath, bucket, false)
    const stat = await fs.lstat(file)
    if (!stat.isFile()) return null
    const raw = await fs.readFile(file, 'utf8')
    return JSON.parse(raw) as T
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    throw error
  }
}

export async function writeVaultData(
  vaultPath: string,
  bucket: VaultDataBucket,
  data: unknown
): Promise<{ success: boolean; updatedAt: number }> {
  const key = `${path.resolve(vaultPath).toLowerCase()}::${bucket}`
  let updatedAt = Date.now()

  const operation = (queues.get(key) || Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const file = await getBucketFilePath(vaultPath, bucket, true)
      updatedAt = Date.now()
      const serialized = JSON.stringify(data, null, 2)
      const tempFile = `${file}.${Date.now()}-${Math.random().toString(36).slice(2, 6)}.tmp`
      await fs.writeFile(tempFile, serialized, 'utf8')
      await fs.rename(tempFile, file)
    })

  queues.set(key, operation)
  try {
    await operation
    return { success: true, updatedAt }
  } finally {
    if (queues.get(key) === operation) {
      queues.delete(key)
    }
  }
}
