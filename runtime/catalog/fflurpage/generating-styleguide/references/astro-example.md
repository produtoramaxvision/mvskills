# Astro preview reference

The files in `../assets/styleguide/` capture the styleguide built in the source project. They are reference material for a generated UI, not a drop-in package or an instruction to convert the target project to Astro.

- `styleguide-example.astro` renders the five sections and uses source theme data without applying the inspected stylesheet to the styleguide interface.
- `styleguide.css` defines the independent Tailwind interface, using the `sg:` prefix and Inter. `InterVariable.ttf` is the preview font used by this example; place it at a valid public asset path if reusing it.
- `../assets/theme-reader/styleguide-theme.ts` provides the framework-neutral CSS reader described in [ui-and-data.md](ui-and-data.md).
- `../assets/theme-reader/styleguide-utils.ts` provides framework-neutral value helpers; `styleguide-client.ts` demonstrates DOM-based tooltips and copying. Confirm clipboard behavior in the actual target environment.

If adapting this reference to Astro, copy the styleguide reference and theme-reader files into appropriate project locations, create the requested `/styleguide` route, update all imports and the public font path, pass the actual entry stylesheet path to `readTheme`, and point the reader to the target stylesheet and its local imports. The sample uses Vite raw imports and an eager CSS glob for `/resources` and `/src`; expand or replace that discovery as needed. Configure compatible Tailwind and PostCSS tooling only when appropriate to the existing stack. The sample includes a noindex directive, but does not itself restrict production access or configure sitemap and navigation exclusions. Apply those requirements using the target project’s deployment and routing conventions. Verify development and production builds, source-change updates, and isolation of styleguide styles.

Adapt the example theme path and scale handling to the target project’s actual data. For a new project, verify the requested spacing steps and complete color, radius, and effect default coverage and preserve the example’s vertical typography and spacing cards; do not add counts, captions, scale headings, or other unrequested content.

When adapting this example, omit categories with no documented data, keep diagnostics out of the rendered page, and include missing categories and limitations in the agent’s reply. Render the page without the host application’s shared navigation, header, or footer, and avoid introductory copy below the title.
