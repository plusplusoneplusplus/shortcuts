import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// tiptap-react's toolbar and TOC panel style themselves with Tailwind
// utilities, so the SPA build must scan the installed package's built modules
// too. Look it up the way Node does (hoisted or nested); its exports map does
// not expose package.json, so require.resolve can't find the folder.
function tiptapReactDist() {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = path.join(dir, 'node_modules', '@plusplusoneplusplus', 'tiptap-react');
    if (existsSync(path.join(candidate, 'package.json'))) {
      return path.join(candidate, 'dist').split(path.sep).join('/');
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('@plusplusoneplusplus/tiptap-react is not installed');
    dir = parent;
  }
}

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./src/**/*.{ts,tsx}', `${tiptapReactDist()}/**/*.js`],
  darkMode: 'class',
  theme: {
    extend: {
      // The CoC icon's blue-violet is the accent everywhere (the iOS app uses
      // the same #5B4BDB light / #8577F5 dark), so Tailwind's blue scale is
      // remapped onto it: every blue-* utility follows the brand.
      colors: {
        blue: {
          50: '#f2f1fd',
          100: '#e5e2fb',
          200: '#cdc7f8',
          300: '#aea5f5',
          400: '#8577f5',
          500: '#6c5ee6',
          600: '#5b4bdb',
          700: '#4a3bcc',
          800: '#3d31a6',
          900: '#2f2780',
          950: '#1d1852',
        },
        // Named colors, used as text-ink, dark:border-line-dark and so on. The
        // name says what the color is for; `-dark` ones are for dark mode.
        accent: { DEFAULT: '#5b4bdb', strong: '#4a3bcc', tint: '#eeecfc', dark: '#8577f5' },
        ink: {
          DEFAULT: '#1e1e1e',
          soft: '#616161',
          faint: '#848484',
          dark: { DEFAULT: '#cccccc', soft: '#a0a0a0', muted: '#9d9d9d', faint: '#999999' },
        },
        line: {
          DEFAULT: '#e0e0e0',
          strong: '#d0d0d0',
          dark: { DEFAULT: '#3c3c3c', strong: '#555555' },
        },
        'page-dark': '#1e1e1e',
        panel: { DEFAULT: '#f3f3f3', dark: '#252526' },
        'raised-dark': '#2d2d2d',
        hover: {
          DEFAULT: '#e8e8e8',
          soft: '#f0f0f0',
          dark: { DEFAULT: '#2a2d2e', soft: '#2a2a2a' },
        },
        danger: { DEFAULT: '#d32f2f', bright: '#f14c4c', dark: '#f48771' },
        success: { DEFAULT: '#16825d', dark: '#3fb950' },
        // GitHub's own colors, for pull requests and the Git views.
        gh: {
          ink: {
            DEFAULT: '#1f2328',
            strong: '#57606a',
            soft: '#656d76',
            dark: { soft: '#8b949e' },
          },
          line: '#d0d7de',
          panel: '#f6f8fa',
          danger: '#cf222e',
        },
      },
      screens: {
        'sm': '640px',
        'md': '768px',
        'lg': '1024px',
      },
      keyframes: {
        'toast-in': {
          from: { opacity: '0', transform: 'translateY(10px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
      },
    },
  },
  plugins: [],
};
