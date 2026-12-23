import { join, resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { siteData } from './data.ts';

// FAULTLINE_REPORTS points at another folder of published reports, to preview them before they are committed.
const reports = resolve(process.env.FAULTLINE_REPORTS ?? join(import.meta.dirname, '../reports'));
const repository = `https://github.com/${process.env.GITHUB_REPOSITORY ?? 'Lazypilottt/faultline'}`;

export default defineConfig({
  // Relative, so that the same build works at any address.
  base: './',
  plugins: [react(), siteData(reports, repository)],
});
