# OpenKubes UI tokens v1

Import `tokens.css` and put `data-ui="light"`, `data-ui="dark"`, or
`data-ui="solar"` on the application surface. The palettes are Light (Ice
Blue), Midnight, and Solarized Light. The host controls theme selection and
storage. Frameworks, fonts, JavaScript and other assets are optional.

Use surface, text, border, accent, link and focus tokens for interaction.
Pair each status foreground with its matching background and a text label.
The configured installation brand controls identity independently of theme.

Consumers can vendor this file from an immutable Console revision. Record the
source revision and SHA-256 and test every palette in the consuming app.
Keep existing token names and roles stable within v1.
