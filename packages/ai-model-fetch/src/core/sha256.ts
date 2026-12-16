const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

export interface Sha256 {
  update(chunk: Uint8Array): void
  digestHex(): string
}

export function createSha256(): Sha256 {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ])
  const w = new Uint32Array(64)
  const block = new Uint8Array(64)
  let blockLen = 0
  // Longitud en bits como dos enteros (alta y baja) para pasar de 4 GB.
  let lenHi = 0
  let lenLo = 0
  let result: string | null = null

  function compress(buf: Uint8Array, off: number): void {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4
      w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]
      const y = w[i - 2]
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7]
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const t1 = (hh + S1 + ch + K[i] + w[i]) | 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) | 0
      hh = g; g = f; f = e; e = (d + t1) | 0
      d = c; c = b; b = a; a = (t1 + t2) | 0
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d
    h[4] += e; h[5] += f; h[6] += g; h[7] += hh
  }

  function addBits(bytes: number): void {
    // bytes < 2^53: separar en parte alta y baja de 32 bits tras multiplicar por 8.
    const lo = (bytes % 0x20000000) * 8
    const hi = Math.floor(bytes / 0x20000000)
    const sum = lenLo + lo
    lenLo = sum >>> 0
    lenHi = (lenHi + hi + (sum > 0xffffffff ? 1 : 0)) >>> 0
  }

  return {
    update(chunk) {
      if (result !== null) throw new Error('sha256: update after digest')
      addBits(chunk.length)
      let pos = 0
      if (blockLen > 0) {
        const n = Math.min(64 - blockLen, chunk.length)
        block.set(chunk.subarray(0, n), blockLen)
        blockLen += n
        pos = n
        if (blockLen < 64) return
        compress(block, 0)
        blockLen = 0
      }
      for (; pos + 64 <= chunk.length; pos += 64) compress(chunk, pos)
      if (pos < chunk.length) {
        block.set(chunk.subarray(pos), 0)
        blockLen = chunk.length - pos
      }
    },
    digestHex() {
      if (result !== null) return result
      const hi = lenHi
      const lo = lenLo
      block[blockLen++] = 0x80
      if (blockLen > 56) {
        block.fill(0, blockLen)
        compress(block, 0)
        blockLen = 0
      }
      block.fill(0, blockLen, 56)
      for (let i = 0; i < 4; i++) {
        block[56 + i] = (hi >>> (24 - i * 8)) & 0xff
        block[60 + i] = (lo >>> (24 - i * 8)) & 0xff
      }
      compress(block, 0)
      let out = ''
      for (let i = 0; i < 8; i++) out += (h[i] >>> 0).toString(16).padStart(8, '0')
      result = out
      return out
    },
  }
}
