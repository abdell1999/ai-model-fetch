import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts', 'src/vue/index.ts'],
  format: ['esm'],
  dts: true,
  clean: true,
  external: ['vue'],
})
