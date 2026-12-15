import type { JSX } from "solid-js";

export type FileTypeIconProps = {
  name: string;
  directory?: boolean;
  open?: boolean;
  size?: number;
  class?: string;
};

type IconKind =
  | "folder"
  | "folder-open"
  | "ts"
  | "tsx"
  | "js"
  | "jsx"
  | "rust"
  | "python"
  | "go"
  | "json"
  | "markdown"
  | "css"
  | "scss"
  | "html"
  | "xml"
  | "svg"
  | "toml"
  | "yaml"
  | "shell"
  | "powershell"
  | "sql"
  | "image"
  | "git"
  | "docker"
  | "license"
  | "package"
  | "cargo"
  | "config"
  | "code"
  | "text"
  | "file";

function basenameOf(input: string): string {
  const normalized = input.replace(/\\/g, "/").replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

function classifyFile(rawName: string, directory?: boolean, open?: boolean): { kind: IconKind; accent?: string } {
  if (directory) {
    return { kind: open ? "folder-open" : "folder" };
  }

  const base = basenameOf(rawName).toLowerCase();

  // Exact special filenames
  if (base === "dockerfile" || base.startsWith("dockerfile.") || base === ".dockerignore" || base.startsWith("docker-compose.")) {
    return { kind: "docker" };
  }
  if (base === ".gitignore" || base === ".gitattributes" || base === ".gitmodules" || base === ".gitkeep" || base === ".gitconfig") {
    return { kind: "git" };
  }
  if (base === "license" || base.startsWith("license.") || base === "copying" || base.startsWith("copying.")) {
    return { kind: "license" };
  }
  if (base === "cargo.toml" || base === "cargo.lock") {
    return { kind: "cargo" };
  }
  if (base === "package.json" || base === "package-lock.json" || base === "pnpm-lock.yaml" || base === "yarn.lock") {
    return { kind: "package" };
  }
  if (base.startsWith(".env") || base === ".editorconfig" || base === ".prettierrc" || base === ".eslintrc") {
    return { kind: "config" };
  }
  if (base === "makefile" || base === "cmakelists.txt") {
    return { kind: "config", accent: "#c96a2e" };
  }

  // Compound extensions
  if (base.endsWith(".d.ts")) return { kind: "ts" };
  if (base.endsWith(".dockerfile")) return { kind: "docker" };

  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : "";

  switch (ext) {
    case "ts":
    case "mts":
    case "cts":
      return { kind: "ts" };
    case "tsx":
      return { kind: "tsx" };
    case "js":
    case "mjs":
    case "cjs":
      return { kind: "js" };
    case "jsx":
      return { kind: "jsx" };
    case "rs":
      return { kind: "rust" };
    case "py":
    case "pyw":
    case "pyi":
      return { kind: "python" };
    case "go":
      return { kind: "go" };
    case "json":
    case "jsonc":
    case "json5":
      return { kind: "json" };
    case "md":
    case "mdx":
    case "markdown":
      return { kind: "markdown" };
    case "css":
      return { kind: "css" };
    case "scss":
    case "sass":
    case "less":
    case "styl":
      return { kind: "scss" };
    case "html":
    case "htm":
      return { kind: "html" };
    case "xml":
    case "xaml":
    case "plist":
      return { kind: "xml" };
    case "svg":
      return { kind: "svg" };
    case "toml":
      return { kind: "toml" };
    case "yaml":
    case "yml":
      return { kind: "yaml" };
    case "sh":
    case "bash":
    case "zsh":
    case "fish":
    case "bat":
    case "cmd":
      return { kind: "shell" };
    case "ps1":
    case "psm1":
    case "psd1":
      return { kind: "powershell" };
    case "sql":
    case "db":
    case "sqlite":
    case "sqlite3":
    case "prisma":
      return { kind: "sql" };
    case "png":
    case "jpg":
    case "jpeg":
    case "webp":
    case "gif":
    case "bmp":
    case "ico":
    case "avif":
      return { kind: "image" };
    case "ini":
    case "cfg":
    case "conf":
    case "lock":
      return { kind: "config" };
    case "vue":
      return { kind: "code", accent: "#3fb27f" };
    case "svelte":
      return { kind: "code", accent: "#e8532a" };
    case "java":
    case "kt":
    case "kts":
      return { kind: "code", accent: "#c96a3a" };
    case "c":
    case "h":
    case "cpp":
    case "cc":
    case "cxx":
    case "hpp":
      return { kind: "code", accent: "#4d82d6" };
    case "cs":
      return { kind: "code", accent: "#7c5cc4" };
    case "rb":
      return { kind: "code", accent: "#d14343" };
    case "php":
      return { kind: "code", accent: "#747bb8" };
    case "swift":
      return { kind: "code", accent: "#e65c3a" };
    case "dart":
      return { kind: "code", accent: "#2799d6" };
    case "lua":
      return { kind: "code", accent: "#3f70c7" };
    case "zig":
      return { kind: "code", accent: "#d89029" };
    case "txt":
    case "log":
    case "rst":
    case "csv":
    case "tsv":
      return { kind: "text" };
    default:
      return { kind: "file" };
  }
}

function FolderSvg(props: { open: boolean; size: number; class?: string }): JSX.Element {
  return (
    <svg
      viewBox="0 0 16 16"
      width={props.size}
      height={props.size}
      fill="none"
      aria-hidden="true"
      class={props.class}
    >
      {props.open ? (
        <>
          <path
            d="M1.75 3.75A1.25 1.25 0 0 1 3 2.5h3.15c.35 0 .68.15.92.41l.83.92c.14.16.35.25.56.25H13a1.25 1.25 0 0 1 1.25 1.25v1.17H3.6a1.1 1.1 0 0 0-1.06.82L1.75 10.5V3.75Z"
            fill="#d99a2b"
            fill-opacity="0.88"
          />
          <path
            d="M2.95 6.85a.85.85 0 0 1 .82-.63h10.48c.55 0 .95.52.8 1.05l-1.15 4.25a1.25 1.25 0 0 1-1.2.93H2.65a.9.9 0 0 1-.88-1.12l1.18-4.48Z"
            fill="#eab44c"
          />
        </>
      ) : (
        <>
          <path
            d="M1.75 3.75A1.25 1.25 0 0 1 3 2.5h3.15c.35 0 .68.15.92.41l.83.92c.14.16.35.25.56.25H13a1.25 1.25 0 0 1 1.25 1.25v7.17A1.25 1.25 0 0 1 13 13.75H3a1.25 1.25 0 0 1-1.25-1.25V3.75Z"
            fill="#e2a63b"
          />
          <path
            d="M1.75 5.45h12.5v7.05A1.25 1.25 0 0 1 13 13.75H3a1.25 1.25 0 0 1-1.25-1.25V5.45Z"
            fill="#efc05c"
            fill-opacity="0.45"
          />
        </>
      )}
    </svg>
  );
}

function BadgeFileSvg(props: {
  size: number;
  bg: string;
  fg?: string;
  label: string;
  class?: string;
}): JSX.Element {
  const fontSize = props.label.length >= 3 ? "5.6" : "6.8";
  return (
    <svg
      viewBox="0 0 16 16"
      width={props.size}
      height={props.size}
      fill="none"
      aria-hidden="true"
      class={props.class}
    >
      <rect x="1.5" y="1.5" width="13" height="13" rx="2.6" fill={props.bg} />
      <text
        x="8"
        y="10.75"
        text-anchor="middle"
        fill={props.fg ?? "#ffffff"}
        font-family="Inter, system-ui, sans-serif"
        font-size={fontSize}
        font-weight="750"
        letter-spacing="-0.2"
      >
        {props.label}
      </text>
    </svg>
  );
}

export function FileTypeIcon(props: FileTypeIconProps): JSX.Element {
  const size = () => props.size ?? 15;
  const meta = () => classifyFile(props.name, props.directory, props.open);

  const renderGlyph = (): JSX.Element => {
    const { kind, accent } = meta();
    const s = size();
    const cls = props.class ? `ag-filetype-icon ${props.class}` : "ag-filetype-icon";

    switch (kind) {
      case "folder":
        return <FolderSvg open={false} size={s} class={cls} />;
      case "folder-open":
        return <FolderSvg open={true} size={s} class={cls} />;
      case "ts":
        return <BadgeFileSvg size={s} bg="#3178c6" label="TS" class={cls} />;
      case "js":
        return <BadgeFileSvg size={s} bg="#d9a520" fg="#1b1c1f" label="JS" class={cls} />;
      case "tsx":
      case "jsx": {
        const stroke = kind === "tsx" ? "#29a3d6" : "#d99d24";
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <circle cx="8" cy="8" r="1.45" fill={stroke} />
            <ellipse cx="8" cy="8" rx="6.1" ry="2.45" stroke={stroke} stroke-width="1.2" />
            <ellipse cx="8" cy="8" rx="6.1" ry="2.45" stroke={stroke} stroke-width="1.2" transform="rotate(60 8 8)" />
            <ellipse cx="8" cy="8" rx="6.1" ry="2.45" stroke={stroke} stroke-width="1.2" transform="rotate(120 8 8)" />
          </svg>
        );
      }
      case "rust":
      case "cargo":
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <circle cx="8" cy="8" r="4.6" stroke="#de5d38" stroke-width="1.5" />
            <circle cx="8" cy="8" r="1.7" fill="#de5d38" />
            <path
              d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.15 1.15M11.45 11.45l1.15 1.15M12.6 3.4l-1.15 1.15M4.55 11.45L3.4 12.6"
              stroke="#de5d38"
              stroke-width="1.45"
              stroke-linecap="round"
            />
          </svg>
        );
      case "python":
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <path
              d="M7.9 2C5.6 2 5.8 3 5.8 3v1.6h2.7v.55H4.2S2.5 4.95 2.5 7.45c0 2.5 1.5 2.4 1.5 2.4h.95V8.6s-.05-1.5 1.48-1.5h2.52s1.4.02 1.4-1.36V3.42S10.56 2 7.9 2Zm-1.2 1.05a.55.55 0 1 1 0 1.1.55.55 0 0 1 0-1.1Z"
              fill="#3b82c4"
            />
            <path
              d="M8.1 14c2.3 0 2.1-1 2.1-1v-1.6H7.5v-.55h4.3s1.7.2 1.7-2.3c0-2.5-1.5-2.4-1.5-2.4h-.95V7.4s.05 1.5-1.48 1.5H7.05s-1.4-.02-1.4 1.36v2.32S5.44 14 8.1 14Zm1.2-1.05a.55.55 0 1 1 0-1.1.55.55 0 0 1 0 1.1Z"
              fill="#e2b33b"
            />
          </svg>
        );
      case "go":
        return <BadgeFileSvg size={s} bg="#00a5cc" label="GO" class={cls} />;
      case "json":
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <path
              d="M5.5 3.1C4.3 3.1 3.8 3.7 3.8 4.8v1.7c0 .8-.45 1.3-1.15 1.5.7.2 1.15.7 1.15 1.5v1.7c0 1.1.5 1.7 1.7 1.7"
              stroke="#d69e2e"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <path
              d="M10.5 3.1c1.2 0 1.7.6 1.7 1.7v1.7c0 .8.45 1.3 1.15 1.5-.7.2-1.15.7-1.15 1.5v1.7c0 1.1-.5 1.7-1.7 1.7"
              stroke="#d69e2e"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <circle cx="8" cy="8" r="1.05" fill="#d69e2e" />
          </svg>
        );
      case "markdown":
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <rect x="1.5" y="3" width="13" height="10" rx="1.8" stroke="#4c7bd9" stroke-width="1.35" />
            <path
              d="M3.8 10.4V5.8l2 2.2 2-2.2v4.6M11.3 5.8v4.3m0 0-1.45-1.55m1.45 1.55 1.45-1.55"
              stroke="#4c7bd9"
              stroke-width="1.35"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        );
      case "css":
      case "scss": {
        const color = kind === "scss" ? "#d15b91" : "#3b82f6";
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <path
              d="M5.75 2.75 4.4 13.25M11.6 2.75l-1.35 10.5M2.75 6h10.5M2.35 10.25h10.5"
              stroke={color}
              stroke-width="1.55"
              stroke-linecap="round"
            />
          </svg>
        );
      }
      case "html":
      case "xml": {
        const color = kind === "html" ? "#e05a2b" : "#d97b2b";
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <path
              d="M5.4 4.5 2.2 8l3.2 3.5M10.6 4.5 13.8 8l-3.2 3.5M9.1 3.3l-2.2 9.4"
              stroke={color}
              stroke-width="1.45"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        );
      }
      case "svg":
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <path
              d="M3.2 12.2 8 3.2l4.8 9"
              stroke="#d9922b"
              stroke-width="1.35"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <circle cx="8" cy="3.2" r="1.4" fill="#d9922b" />
            <circle cx="3.2" cy="12.2" r="1.4" fill="#d9922b" />
            <circle cx="12.8" cy="12.2" r="1.4" fill="#d9922b" />
            <path d="M5.2 8.7h5.6" stroke="#d9922b" stroke-width="1.2" stroke-linecap="round" />
          </svg>
        );
      case "toml":
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <path
              d="M4.6 3.2H2.8v9.6h1.8M11.4 3.2h1.8v9.6h-1.8M5.8 5.4h4.4M8 5.4v5.5"
              stroke="#9a67d8"
              stroke-width="1.45"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        );
      case "yaml":
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <circle cx="3.5" cy="4.4" r="1.2" fill="#d94862" />
            <circle cx="3.5" cy="8" r="1.2" fill="#d94862" />
            <circle cx="3.5" cy="11.6" r="1.2" fill="#d94862" />
            <path
              d="M6.4 4.4h6.4M6.4 8h4.8M6.4 11.6h6.4"
              stroke="#d94862"
              stroke-width="1.45"
              stroke-linecap="round"
            />
          </svg>
        );
      case "shell":
      case "powershell": {
        const color = kind === "powershell" ? "#3b82d6" : "#2da057";
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" stroke={color} stroke-width="1.35" />
            <path
              d="m4.5 6.1 2.2 1.9-2.2 1.9M8.1 10.1h3.3"
              stroke={color}
              stroke-width="1.4"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        );
      }
      case "sql":
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <ellipse cx="8" cy="4.1" rx="4.75" ry="1.85" stroke="#289db5" stroke-width="1.35" />
            <path
              d="M3.25 4.1v7.8c0 1.02 2.13 1.85 4.75 1.85s4.75-.83 4.75-1.85V4.1"
              stroke="#289db5"
              stroke-width="1.35"
            />
            <path
              d="M3.25 8c0 1.02 2.13 1.85 4.75 1.85s4.75-.83 4.75-1.85"
              stroke="#289db5"
              stroke-width="1.25"
            />
          </svg>
        );
      case "image":
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <rect x="2" y="2.5" width="12" height="11" rx="1.8" stroke="#9b5de5" stroke-width="1.35" />
            <circle cx="5.6" cy="5.9" r="1.15" fill="#9b5de5" />
            <path
              d="m3.1 11.9 3.1-3.15a.6.6 0 0 1 .85 0l1.65 1.65 1.45-1.45a.6.6 0 0 1 .85 0l1.9 2.95"
              stroke="#9b5de5"
              stroke-width="1.3"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        );
      case "git":
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <rect
              x="8"
              y="1.6"
              width="9.05"
              height="9.05"
              rx="1.6"
              transform="rotate(45 8 1.6)"
              fill="#e05239"
            />
            <circle cx="8" cy="5.7" r="1" fill="#ffffff" />
            <circle cx="8" cy="10.4" r="1" fill="#ffffff" />
            <circle cx="10.4" cy="8.1" r="1" fill="#ffffff" />
            <path
              d="M8 6.7v2.7M8.7 6.4l1.1 1.1"
              stroke="#ffffff"
              stroke-width="1.15"
              stroke-linecap="round"
            />
          </svg>
        );
      case "docker":
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <rect x="3" y="6.6" width="2.2" height="2" rx="0.35" fill="#2496ed" />
            <rect x="5.7" y="6.6" width="2.2" height="2" rx="0.35" fill="#2496ed" />
            <rect x="8.4" y="6.6" width="2.2" height="2" rx="0.35" fill="#2496ed" />
            <rect x="5.7" y="4.1" width="2.2" height="2" rx="0.35" fill="#2496ed" />
            <rect x="8.4" y="4.1" width="2.2" height="2" rx="0.35" fill="#2496ed" />
            <path
              d="M2.2 9.4h10.2c1.1 0 1.85-.45 2.15-1.15.25 1.85-.8 4.45-4.4 4.45H5.5c-2.25 0-3.3-1.4-3.3-3.3Z"
              fill="#2496ed"
            />
          </svg>
        );
      case "license":
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <circle cx="8" cy="6.4" r="3.4" stroke="#d4972a" stroke-width="1.4" />
            <path
              d="M6.1 9.5 5.2 14l2.8-1.45L10.8 14l-.9-4.5"
              stroke="#d4972a"
              stroke-width="1.35"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        );
      case "package":
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <path
              d="M8 2 13.2 4.9v6.2L8 14 2.8 11.1V4.9L8 2Z"
              stroke="#3b9e56"
              stroke-width="1.35"
              stroke-linejoin="round"
            />
            <path d="M2.9 5 8 7.9 13.1 5M8 7.9v6" stroke="#3b9e56" stroke-width="1.25" stroke-linejoin="round" />
          </svg>
        );
      case "config": {
        const color = accent ?? "#7c879e";
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <circle cx="8" cy="8" r="2.2" stroke={color} stroke-width="1.35" />
            <path
              d="M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.15 1.15M10.95 10.95l1.15 1.15M12.1 3.9l-1.15 1.15M5.05 10.95 3.9 12.1"
              stroke={color}
              stroke-width="1.35"
              stroke-linecap="round"
            />
          </svg>
        );
      }
      case "code": {
        const color = accent ?? "#4d82d6";
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <path
              d="M3.5 2.25h5.8L12.5 5.45v8.3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V3.25a1 1 0 0 1 1-1Z"
              stroke={color}
              stroke-width="1.3"
              stroke-linejoin="round"
            />
            <path
              d="M6.4 7.7 4.9 9.2l1.5 1.5M9.6 7.7l1.5 1.5-1.5 1.5"
              stroke={color}
              stroke-width="1.3"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        );
      }
      case "text":
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <path
              d="M3.5 2.25h5.8L12.5 5.45v8.3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V3.25a1 1 0 0 1 1-1Z"
              stroke="#6b7a99"
              stroke-width="1.3"
              stroke-linejoin="round"
            />
            <path
              d="M5.25 7.25h5.5M5.25 9.65h5.5M5.25 12.05h3.5"
              stroke="#6b7a99"
              stroke-width="1.25"
              stroke-linecap="round"
            />
          </svg>
        );
      case "file":
      default:
        return (
          <svg viewBox="0 0 16 16" width={s} height={s} fill="none" aria-hidden="true" class={cls}>
            <path
              d="M3.5 2.25h5.8L12.5 5.45v8.3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V3.25a1 1 0 0 1 1-1Z"
              stroke="currentColor"
              stroke-opacity="0.72"
              stroke-width="1.3"
              stroke-linejoin="round"
            />
            <path
              d="M9.1 2.4v3.2h3.2"
              stroke="currentColor"
              stroke-opacity="0.72"
              stroke-width="1.2"
              stroke-linejoin="round"
            />
          </svg>
        );
    }
  };

  return renderGlyph();
}
