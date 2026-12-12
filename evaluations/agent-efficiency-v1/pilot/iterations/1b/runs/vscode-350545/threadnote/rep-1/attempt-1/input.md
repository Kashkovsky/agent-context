Resolve the issue below in the repository in the current directory. Change the code so that the issue is fixed, and check your change as you would before you open a pull request. Do not commit.

# Add a dedicated link color token for hover/widget/tooltip content

When customizing `editorHoverWidget.background`/`editorHoverWidget.foreground`  any links rendered inside the hover still use the global `textLink.foreground` / `editorLink.activeForeground`. In the case user/theme creator want to have light-themed hover for generally dark theme or the other way around, the link text color (which usually set for the general theme) inside it would have a low contrast.

There's currently no way to override link colors scoped to the hover widget without changing the link color globally, which would break links color everywhere else.

Suggestion: Introduce a widget-scoped link color, for example:

`editorHoverWidget.linkForeground` — foreground color for links rendered inside the editor hover widget, falling back to `textLink.foreground` if not set.

(If this is approved I can try to work on this and write a PR)
