import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  base: '/TCEMS/', // 👈 這裡一定要改成您的倉庫名稱
})