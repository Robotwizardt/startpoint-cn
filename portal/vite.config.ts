import path from "node:path"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"

export default defineConfig({
    root: path.resolve(__dirname),
    plugins: [react()],
    base: "/portal/",
    server: {
        port: 5174,
        proxy: {
            "/api/portal": {
                target: "http://localhost:8001",
                changeOrigin: true,
            },
        },
    },
    build: {
        outDir: "../web/portal",
        emptyOutDir: true,
    },
})
