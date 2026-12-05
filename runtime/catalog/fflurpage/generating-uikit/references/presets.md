# UI kit preset specification

Use this reference for new kits. These are the intended **reference targets**, not values to impose over a project's documented design. Map to the closest suitable actual project values as directed by `SKILL.md`. The three columns describe complete, mutually exclusive kit-level visual presets. Dimensions below are CSS pixels at the reference project's 16px root / 4px spacing unit. Use closest documented values where the target differs. Preserve interaction semantics and readable controls, and report unavoidable deviations. `[assets/reference/preview.css](../assets/reference/preview.css)` and `[UIKitPreview.tsx](../assets/reference/UIKitPreview.tsx)` are the detailed, current implementation reference; the theme file shows how its semantic roles map to the sample palette. Reference-specific preview-only markup and demo form behavior are not production requirements.

## Shared behavior and color roles

- Use a project sans-serif family and documented typography styles. Reference text uses Inter, and button typography uses the reference theme's `body-sm` (14px normal) or `body-md` (16px normal), with the compact sm using `body-xs` (12px normal). For input, select and choice labels use normal-weight 12px in Compact and 14px for Sharp/Rounded, except input/select field labels, which are always 12px muted normal. The preview shell has its own typography; do not make that the target component font unless it is the project's own font.
- Reference colors: primary button = grayscale-950 on inverse/white; primary hover = grayscale-800; secondary = white with grayscale-300 line and primary text, hover grayscale-50 with the same border; ghost = transparent with primary text, hover grayscale-100; destructive = destructive-600 with inverse text, hover destructive-500. Disabled button = grayscale-200 fill, disabled/muted content, transparent border, no active hover.
- Input/select: default white fill, grayscale-300 line, primary text and grayscale-400 placeholder; normal hover uses grayscale-400 at 60% opacity, focus grayscale-400 at 80% opacity. On focus, keep exactly this subtle border-color change; do not add a focus ring, outline, glow, shadow, or other additional detail. Disabled fill grayscale-100, subtle grayscale-200 line and disabled text. Invalid line/text destructive-500; error hover destructive-400; associated error text is 12px with 4px top gap. Normal and error field states must be distinguishable without relying solely on color.
- Checkbox/switch on and radio selected use brand-600; checkbox and radio on-hover use brand-700. Checkbox/switch/radio disabled state uses muted grayscale fill, line and content; control labels are 8px from controls. Preserve keyboard focus behavior without adding focus rings, outlines, glows, shadows, or unrequested visual details. The reference uses 14px control-label text for Sharp/Rounded, 12px for Compact.
- Status chips: outlined white with subtle line; dashed transparent with subtle dashed line and muted text; neutral grayscale-100; info, success, warning and destructive use the corresponding 50 surface and 700 text (warning text 800), without visible border; for an absent warning/orange family use the imported Tailwind orange scale. Map semantic statuses to target roles, not arbitrary colors. Disabled chips are muted. Non-removable chips are not interactive; a removable chip is a single button with a descriptive accessible name, its X is decorative, and `iconOnly` is not removable.
- States: buttons support primary, secondary, ghost, destructive and disabled; text controls support default, hover, keyboard focus, disabled and invalid; checkbox supports unchecked, checked, indeterminate, disabled unchecked and disabled checked; radio supports selected/unselected and disabled, with mutually exclusive choices in a labeled group; switch supports on/off and disabled on/off. Tooltips show on hover/focus, not as the only accessible label for an icon-only trigger. Dialogs use accessible title, optional description, explicit close, proper keyboard handling, and focus management.

## Buttons

All buttons support `sm`, `md`, `lg`, text, leading/trailing icons, icon-only with an accessible label, enabled/disabled states, and the four variants above. Icon-only controls are square and keep the height for their size. Icon sizes: sm 12px, md 14px, lg 16px. Content gap is the gap between icon and text. Buttons use 400-weight reference typography.

| Preset | Size | Height | Horizontal padding | Content gap | Radius | Text |
|---|---|---:|---:|---:|---:|---:|
| Sharp | sm | 32 | 10 | 4 | 2 | 14 |
| Sharp | md | 40 | 16 | 6 | 2 | 14 |
| Sharp | lg | 56 | 28 | 8 | 2 | 16 |
| Rounded | sm | 32 | 10 | 4 | full pill | 14 |
| Rounded | md | 40 | 16 | 6 | full pill | 14 |
| Rounded | lg | 56 | 28 | 8 | full pill | 16 |
| Compact | sm | 20 | 4 | 2 | 6 | 12 |
| Compact | md | 28 | 8 | 4 | 8 | 14 |
| Compact | lg | 32 | 10 | 4 | 8 | 14 |

## Inputs and selects

Both support `sm` and `lg`, optional visible label (otherwise an accessible name), and disabled/error states. Input supports leading and trailing decorative icons; select uses a trailing chevron. Input icon sizes sm 14px / lg 16px, muted; horizontal gap from icon to text 4px. Field labels are 12px normal muted, with a 4px label/control gap in Sharp/Rounded and 2px in Compact. Text/control sizes: Sharp/Rounded 14px, Compact 12px. Input/select horizontal padding is 8px sm and 10px lg across presets. Map accessible sizing and padding to project tokens.

| Preset | sm height | lg height | sm radius | lg radius |
|---|---:|---:|---:|---:|
| Sharp | 32 | 40 | 2 | 2 |
| Rounded | 32 | 40 | 8 | 10 |
| Compact | 28 | 32 | 6 | 8 |

Selects use real selectable options and a keyboard-operable popup, support controlled/uncontrolled value, placeholder, optional disabled options, `required`, form name and associated errors. Optional selects include the placeholder as a first menu item that clears the selection; required selects do not offer clearing to empty. Menu appears aligned over the trigger's selected text when possible, with no side offset, at least trigger width, 2px internal padding, `shadow-lg` reference, and max height 240px with scrolling. Reference item height at least 32px, padding 6px vertical and 6px horizontal for sm / 8px for lg; highlight grayscale-100. Item text uses project sans: 14px except Compact 12px. Menu/item radii:

| Preset | sm menu / item | lg menu / item |
|---|---|---|
| Sharp | 2 / 2 | 2 / 2 |
| Rounded | 8 / 6 | 10 / 8 |
| Compact | 6 / 4 | 8 / 6 |

## Chips

Each supports `sm` and `lg`, outlined, dashed, neutral, info, success, warning, destructive, optional start/end icons, icon-only and removable (not both icon-only and removable). Keep the label accessible for icon-only. 12px text with 18px line height, 6px horizontal padding, 4px icon gap, 14px icons. Icon-only chips are square; sizes below are heights.

| Preset | sm | lg | sm radius | lg radius |
|---|---:|---:|---:|---:|
| Sharp | 24 | 28 | 2 | 2 |
| Rounded | 24 | 28 | full pill | full pill |
| Compact | 20 | 24 | 6 | 8 |

## Checkbox, radio and switch

| Preset | Checkbox | Checkbox radius | Radio | Switch track | Switch thumb |
|---|---|---:|---|---|---|
| Sharp | 18 × 18 | 2 | 18 × 18 | 32 × 18 | 14 × 14 |
| Rounded | 18 × 18 | 6 | 18 × 18 | 32 × 18 | 14 × 14 |
| Compact | 16 × 16 | 4 | 16 × 16 | 28 × 16 | 12 × 12 |

Radio controls remain circular in all presets: selected is a white surface with blue/brand border and 8px brand center dot; disabled uses muted border/surface and dot. Switch tracks and thumbs are fully rounded, track padding 2px; off track grayscale-300, on brand-600, thumb white; disabled track grayscale-200 and thumb grayscale-100. Checkbox uses a 14px check/minus indicator. Disabled controls cannot be changed and must retain the disabled appearance on hover.

## Tooltip and dialog

Tooltip: above trigger by default, 6px offset, collision-aware positioning, max width 240px, 12px text, grayscale-900 background and inverse text, `shadow-sm` reference; x padding 6px for all, y padding 6px Sharp/Rounded and 2px Compact. Radius Sharp 2px, Rounded 8px, Compact 6px. Opens on hover (reference 600ms) and keyboard focus; closes on Escape or when interaction leaves. Use a shared provider at the application layout level where appropriate rather than one per tooltip.

Dialog: reference 480px wide, 20px viewport margins, max viewport height with internal scrolling, 20px padding, white surface, subtle line, 20% black backdrop, `0 8px 24px` black 8% shadow. Dialog radius Sharp 2px, Rounded 20px, Compact 12px. Header title 18px medium with optional description 4px below; header-to-content 16px; content internal gap 12px; content-to-actions 28px; action gap 8px. Reference uses an lg input filling the dialog and secondary/primary action buttons from the chosen kit. Each dialog action button must be at least as tall as the tallest input or select in that dialog. Select the matching or next larger button size based on the actual mapped heights: for the reference lg input use md (40px) in Sharp/Rounded, and lg (32px) in Compact. Re-check the relationship after mapping to project tokens. A form's primary action validates/submits and closes only on success; cancellation closes without submitting. Reusable dialog accepts a trigger element, title, optional description, content and optional actions, plus appropriate open state controls. Never imply a preview-only example persists data.

## Compact with sharper corners

Apply Compact heights, padding, typography, and interaction behavior above. Replace corner radii with the corresponding Sharp values: buttons and chips 2px; inputs/select triggers 2px; select menu and items 2px; checkbox 2px; tooltip and dialog 2px. Radio and switch remain circular. Full-pill or circle semantics remain for actual circular radio controls, switches, and thumbs; do not make them square.
