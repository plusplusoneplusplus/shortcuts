/** @type {import('tailwindcss').Config} */
// Same Tailwind 3 palette and class names as the web dashboard
// (packages/coc/tailwind.config.js), rendered natively through NativeWind.
module.exports = {
  content: ['./App.tsx', './src/**/*.{ts,tsx}'],
  darkMode: 'media',
  presets: [require('nativewind/preset')],
  theme: { extend: {} },
  plugins: [],
};
