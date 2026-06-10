/** @type {import('tailwindcss').Config} */
const preset = require('@eazepay/ui/tailwind-preset');
module.exports = {
  presets: [preset],
  content: [
    './app/**/*.{ts,tsx}',
    './components/**/*.{ts,tsx}',
    './lib/**/*.{ts,tsx}',
    '../../libs/ui/src/web/**/*.{ts,tsx}',
  ],
  theme: {
    extend: {
      colors: {
        // A&E Solutions Intelligence reference palette — app-scoped tokens
        // layered over the shared preset (libs/ui stays untouched; other
        // apps inherit later only after sign-off). The A&E light blue is
        // Tailwind's built-in blue-500 / blue-300 / blue-100 — exact hex
        // matches (#3B82F6 / #93C5FD / #DBEAFE), so no custom token is
        // needed for it. `accent` keeps the preset navy (primary buttons,
        // active tab underline) per the reference's "navy fills" rule.
        paper: '#F7F8FA', // near-white app background
        ink: '#0F172A', // navy — primary text / fills / hero band
        ink2: '#1E293B', // navy — secondary
        muted: '#475569', // dark grey — body text, eyebrows
        soft: '#94A3B8', // grey — softest text/icons
        line: '#E2E8F0', // light grey border
        line2: '#EEF1F5', // hairline grey border
      },
    },
  },
};
