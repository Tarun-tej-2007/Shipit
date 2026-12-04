import type { Config } from 'tailwindcss';

const config: Config = {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        canvas: '#09090b',
        surface: {
          DEFAULT: '#0f1117',
          elevated: '#151922',
          hover: '#1b202b',
        },
        border: {
          subtle: '#1e2430',
          DEFAULT: '#262d3d',
          strong: '#343e54',
        },
        accent: {
          DEFAULT: '#38bdf8',
          muted: '#0ea5e9',
          glow: 'rgba(56, 189, 248, 0.14)',
        },
      },
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'sans-serif'],
        mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
    },
  },
  plugins: [],
};

export default config;
