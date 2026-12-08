import type { Metadata } from "next";
import "./styles.css";
import "./dashboard.css";
import "./about/about.css";
import { InsyncAuthProvider } from "../lib/auth-client.js";

export const metadata: Metadata = {
  title: "Insync",
  description: "Human-agent collaborative document workspace"
};

const THEME_INIT_SCRIPT = `
  try {
    var t = localStorage.getItem("insync_theme");
    document.documentElement.setAttribute("data-theme", t === "dark" ? "dark" : "light");
  } catch (e) {
    document.documentElement.setAttribute("data-theme", "light");
  }
`;

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="antialiased font-sans" suppressHydrationWarning>
        <InsyncAuthProvider>{children}</InsyncAuthProvider>
      </body>
    </html>
  );
}
