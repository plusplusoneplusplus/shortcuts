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
