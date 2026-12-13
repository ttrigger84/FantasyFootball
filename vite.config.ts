import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  test: { include: ["src/**/*.test.ts", "supabase/tests/**/*.test.ts"] },
} as never);
