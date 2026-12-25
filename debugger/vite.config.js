import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  resolve: {
    // y-cinder is linked from the parent directory, so without this its imports
    // resolve to the root node_modules and bundle a second Yjs and Firebase.
    dedupe: ['yjs', 'lib0', '@firebase/app', '@firebase/firestore', '@firebase/storage'],
  },
  test: {
    environment: 'jsdom',
    globals: true,
    include: ['src/**/*.test.{ts,tsx}'],
  },
})
