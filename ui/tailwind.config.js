/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      colors: {
        surface: {
          0: "#0f1012",
          1: "#16171b",
          2: "#1e2026",
          3: "#262932",
        },
        ink: {
          primary: "#eceef2",
          secondary: "#a1a6b4",
          muted: "#6e7485",
        },
      },
      transitionTimingFunction: {
        snappy: "cubic-bezier(0.23, 1, 0.32, 1)",
      },
    },
  },
  plugins: [],
};
