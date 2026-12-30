import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'

const LOCAL = 0x04034b50
const ENTRY = 0x02014b50
const END = 0x06054b50

/** Unpacks a zip into memory. Stops as soon as the real contents pass `limit` bytes, whatever size the file claims. */
export function unzip(file: Buffer, wanted: RegExp, limit: number): Record<string, Buffer> {
  let end = file.length - 22
  while (end >= 0 && file.readUInt32LE(end) !== END) end--
  if (end < 0) throw new Error('Not a zip file')
  const files: Record<string, Buffer> = {}
  let left = limit
  let at = file.readUInt32LE(end + 16)
  for (let count = file.readUInt16LE(end + 10); count > 0; count--) {
    if (file.readUInt32LE(at) !== ENTRY) throw new Error('Damaged zip file')
    const [method, check, size, length, name, extra, comment] = [file.readUInt16LE(at + 10), file.readUInt32LE(at + 16), file.readUInt32LE(at + 20), file.readUInt32LE(at + 24), file.readUInt16LE(at + 28), file.readUInt16LE(at + 30), file.readUInt16LE(at + 32)]
    const start = file.readUInt32LE(at + 42)
    const path = file.toString('utf8', at + 46, at + 46 + name)
    at += 46 + name + extra + comment
    if (!wanted.test(path)) continue
    if (file.readUInt32LE(start) !== LOCAL || Object.hasOwn(files, path)) throw new Error('Damaged zip file')
    const from = start + 30 + file.readUInt16LE(start + 26) + file.readUInt16LE(start + 28)
    const packed = file.subarray(from, from + size)
    if (method !== 0 && method !== 8) throw new Error('Unknown packing method')
    if (left < 1) throw new RangeError('Too large')
    const content = method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: left })
    if (content.length > left) throw new RangeError('Too large')
    // A flipped digit can still be a readable rating.
    if (content.length !== length || crc32(content) !== check) throw new Error('Damaged zip file')
    left -= content.length
    files[path] = content
  }
  return files
}

export function zip(files: Record<string, Buffer>, pack = false): Buffer {
  const parts: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  for (const [path, content] of Object.entries(files)) {
    const name = Buffer.from(path)
    const data = pack ? deflateRawSync(content) : content
    // The fields a file's own header and its entry in the directory share.
    const shared = Buffer.alloc(26)
    shared.writeUInt16LE(20, 0)
    shared.writeUInt16LE(pack ? 8 : 0, 4)
    shared.writeUInt32LE(crc32(content), 10)
    shared.writeUInt32LE(data.length, 14)
    shared.writeUInt32LE(content.length, 18)
    shared.writeUInt16LE(name.length, 22)
    const position = Buffer.alloc(14)
    position.writeUInt32LE(offset, 10)
    parts.push(Buffer.from('PK\x03\x04'), shared, name, data)
    directory.push(Buffer.from('PK\x01\x02'), Buffer.from([20, 0]), shared, position, name)
    offset += 30 + name.length + data.length
  }
  const end = Buffer.alloc(18)
  end.writeUInt16LE(Object.keys(files).length, 4)
  end.writeUInt16LE(Object.keys(files).length, 6)
  end.writeUInt32LE(Buffer.concat(directory).length, 8)
  end.writeUInt32LE(offset, 12)
  return Buffer.concat([...parts, ...directory, Buffer.from('PK\x05\x06'), end])
}
