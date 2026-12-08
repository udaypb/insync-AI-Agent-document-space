// Type shim for next/navigation — the real module is resolved by the Next.js
// build pipeline. This stub lets plain `tsc --noEmit` find the types without
// the Next.js TypeScript plugin being active (a known limitation with
// Next 16 + pnpm + NodeNext module resolution).
declare module "next/navigation" {
  export function useRouter(): {
    push: (href: string) => void;
    replace: (href: string) => void;
    prefetch: (href: string) => void;
    back: () => void;
    forward: () => void;
    refresh: () => void;
  };
  export function usePathname(): string;
  export function useSearchParams(): URLSearchParams;
  export function useParams(): Record<string, string | string[]>;
  export function redirect(url: string): never;
  export function notFound(): never;
}
