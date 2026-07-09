// supabase/functions/_shared/globals.d.ts
export {};

declare global {
  interface EdgeRuntime {
    waitUntil: (promise: Promise<unknown>) => void;
  }
  const EdgeRuntime: EdgeRuntime;
}
