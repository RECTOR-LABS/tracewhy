/* Wildcard type for `.astro` imports under `tsc --noEmit` (the Astro language
 * server provides per-component types; tsc has none). Used only by component
 * tests that render through the container API. */
declare module '*.astro' {
  const component: unknown;
  export default component;
}
