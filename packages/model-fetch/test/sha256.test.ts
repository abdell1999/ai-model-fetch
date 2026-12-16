import { describe, expect, it } from 'vitest'
import { createSha256 } from '../src/core/sha256'

const enc = new TextEncoder()
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')

describe('createSha256', () => {
  it('vacío', () => {
    expect(createSha256().digestHex()).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  })

  it('abc', () => {
    const h = createSha256()
    h.update(enc.encode('abc'))
    expect(h.digestHex()).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  it('un millón de a', () => {
    const h = createSha256()
    const chunk = new Uint8Array(1000).fill(97)
    for (let i = 0; i < 1000; i++) h.update(chunk)
    expect(h.digestHex()).toBe('cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0')
  })

  it('3 MB aleatorios en trozos de tamaño aleatorio igual a crypto.subtle', async () => {
    const data = new Uint8Array(3 * 1024 * 1024)
    let seed = 12345
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32)
    for (let i = 0; i < data.length; i++) data[i] = (rnd() * 256) | 0
    const h = createSha256()
    for (let pos = 0; pos < data.length; ) {
      const n = Math.min(1 + Math.floor(rnd() * 70000), data.length - pos)
      h.update(data.subarray(pos, pos + n))
      pos += n
    }
    expect(h.digestHex()).toBe(hex(await crypto.subtle.digest('SHA-256', data)))
  })

  it('update tras digestHex lanza', () => {
    const h = createSha256()
    h.digestHex()
    expect(() => h.update(new Uint8Array(1))).toThrow()
  })

  it('digestHex repetido da lo mismo', () => {
    const h = createSha256()
    h.update(enc.encode('abc'))
    expect(h.digestHex()).toBe(h.digestHex())
  })
})
