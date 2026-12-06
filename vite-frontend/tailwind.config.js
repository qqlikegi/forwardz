import {heroui} from "@heroui/theme"

// ForwardZ 主题：iOS 风格（系统蓝强调色 + 高对比系统灰阶 + 连续圆角）
const lightGray = {
  50: "#F9F9FB", 100: "#F2F2F7", 200: "#E5E5EA", 300: "#D1D1D6", 400: "#76767F",
  500: "#686870", 600: "#52525B", 700: "#3F3F46", 800: "#27272A", 900: "#1C1C1E",
}
const darkGray = {
  50: "#0D0D0F", 100: "#1C1C1E", 200: "#2C2C2E", 300: "#3A3A3C", 400: "#82828C",
  500: "#9898A2", 600: "#AEAEB2", 700: "#C7C7CC", 800: "#E5E5EA", 900: "#F2F2F7",
}
const blue = {
  50: "#EAF3FF", 100: "#D5E8FF", 200: "#AACFFF", 300: "#7FB6FF", 400: "#3F97FF",
  500: "#007AFF", 600: "#0066D6", 700: "#0052AD", 800: "#003D82", 900: "#002957",
}
const blueDark = {
  50: "#001A38", 100: "#002957", 200: "#003D82", 300: "#0052AD", 400: "#0066D6",
  500: "#0A84FF", 600: "#409CFF", 700: "#70B5FF", 800: "#A6D1FF", 900: "#D6EAFF",
}
const greenLight = {
  50: "#F0FDF4", 100: "#DCFCE7", 200: "#BBF7D0", 300: "#86EFAC", 400: "#4ADE80",
  500: "#15803D", 600: "#15803D", 700: "#166534", 800: "#14532D", 900: "#052E16",
}
const amberLight = {
  50: "#FFFBEB", 100: "#FEF3C7", 200: "#FDE68A", 300: "#FCD34D", 400: "#F59E0B",
  500: "#B45309", 600: "#B45309", 700: "#92400E", 800: "#78350F", 900: "#451A03",
}
const redLight = {
  50: "#FEF2F2", 100: "#FEE2E2", 200: "#FECACA", 300: "#FCA5A5", 400: "#F87171",
  500: "#B91C1C", 600: "#B91C1C", 700: "#991B1B", 800: "#7F1D1D", 900: "#450A0A",
}

/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    './src/layouts/**/*.{js,ts,jsx,tsx,mdx}',
    './src/pages/**/*.{js,ts,jsx,tsx,mdx}',
    './src/components/**/*.{js,ts,jsx,tsx,mdx}',
    "./node_modules/@heroui/theme/dist/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {},
  },
  darkMode: "class",
  plugins: [heroui({
    layout: {
      radius: { small: "0.375rem", medium: "0.5rem", large: "0.75rem" },
      borderWidth: { small: "1px", medium: "1px", large: "2px" },
    },
    themes: {
      light: {
        colors: {
          background: "#F2F2F7",
          foreground: "#1C1C1E",
          divider: "rgba(60, 60, 67, 0.14)",
          focus: "#007AFF",
          content1: "#FFFFFF",
          content2: "#F2F2F7",
          content3: "#E5E5EA",
          content4: "#D1D1D6",
          default: { ...lightGray, DEFAULT: "#E5E5EA", foreground: "#1C1C1E" },
          primary: { ...blue, DEFAULT: "#007AFF", foreground: "#FFFFFF" },
          success: { ...greenLight, DEFAULT: "#15803D", foreground: "#FFFFFF" },
          warning: { ...amberLight, DEFAULT: "#B45309", foreground: "#FFFFFF" },
          danger: { ...redLight, DEFAULT: "#B91C1C", foreground: "#FFFFFF" },
        },
      },
      dark: {
        colors: {
          background: "#000000",
          foreground: "#F2F2F7",
          divider: "rgba(235, 235, 245, 0.14)",
          focus: "#0A84FF",
          content1: "#1C1C1E",
          content2: "#2C2C2E",
          content3: "#3A3A3C",
          content4: "#48484A",
          default: { ...darkGray, DEFAULT: "#2C2C2E", foreground: "#F2F2F7" },
          primary: { ...blueDark, DEFAULT: "#0A84FF", foreground: "#FFFFFF" },
        },
      },
    },
  })],
}
