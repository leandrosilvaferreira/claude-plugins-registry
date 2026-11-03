// Draws the status band from its state. Pure: the UI components, handlers and layout model
// are passed in, so there is no `$` and no engine import here.
import { buttonLabel } from "./layout.mjs";
import { safeHref } from "./band-state.mjs";

/**
 * @param {{ Box: any, Text: any, Button: any, Link: any }} ui
 * @param {{
 *   s: import("./band-state.mjs").State,
 *   model: { buttonRows: { id: any, label: string }[][], infoRows: any[][] },
 *   wrap: boolean,
 *   buttons: any[],
 *   armed: any,
 *   press: (id: any) => unknown,
 *   close: () => unknown,
 *   bodyColumns: number | undefined,
 *   below: any,
 * }} p
 */
export function drawBand({ Box, Text, Button, Link }, p) {
  const { s, model, wrap, buttons, armed, press, close, bodyColumns, below } = p;
  // The close button leads the first row: the first button row, else the first info row.
  const closeButton = () => Button({ key: "close", plain: true, label: "✕", onPress: close });
  const prItem = () =>
    s.pr && safeHref(s.pr.url)
      ? Link({ href: s.pr.url, children: [Text({ children: `#${s.pr.number} ↗` })] })
      : Text({ children: `#${s.pr?.number} ↗` });
  let mine;
  if (wrap) {
    // Proportional font: one wrapping row, the panel decides where to break by its real width.
    const info = [];
    if (s.worktree)
      info.push(
        Text({ dimColor: true, wrap: "truncate-middle", children: `\u{1F333} ${s.worktree}` }),
      );
    if (s.branch)
      info.push(Text({ dimColor: true, wrap: "truncate-middle", children: `⎇ ${s.branch}` }));
    if (s.pr) info.push(Box({ key: "info-pr", children: [prItem()] }));
    const rowProps = {
      flexDirection: "row",
      flexWrap: "wrap",
      columnGap: 1,
      rowGap: 0,
      alignItems: "center",
    };
    const btns = buttons.map((id) =>
      Button({
        key: `btn-${id}`,
        plain: true,
        label: buttonLabel(id, id === armed, s.pr?.number),
        onPress: () => press(id),
      }),
    );
    // The line breaks after the last button: info starts a row of its own. Without buttons or info there is one row.
    if (btns.length && info.length)
      mine = Box({
        key: "band-wrap",
        flexDirection: "column",
        children: [
          Box({ key: "band-buttons", ...rowProps, children: [closeButton(), ...btns] }),
          Box({ key: "band-info", ...rowProps, children: info }),
        ],
      });
    else
      mine = Box({
        key: "band-wrap",
        ...rowProps,
        children: [closeButton(), ...btns, ...info],
      });
  }
  const rows = model.buttonRows.map((row, r) =>
    Box({
      key: `btn-row-${r}`,
      flexDirection: "row",
      gap: 1,
      children: [
        ...(r === 0 ? [closeButton()] : []),
        ...row.map((b) =>
          Button({
            key: `btn-${b.id}`,
            plain: true,
            label: b.label,
            onPress: () => press(b.id),
          }),
        ),
      ],
    }),
  );
  model.infoRows.forEach((row, r) => {
    const items = row.map((i) => {
      if (i.kind === "pr") return prItem();
      return Text({
        dimColor: true,
        children: `${i.kind === "worktree" ? "\u{1F333}" : "⎇"} ${i.text}`,
      });
    });
    rows.push(
      Box({
        key: `info-row-${r}`,
        flexDirection: "row",
        gap: 2,
        width: bodyColumns,
        children: r === 0 && !model.buttonRows.length ? [closeButton(), ...items] : items,
      }),
    );
  });
  mine ??= Box({ flexDirection: "column", children: rows });
  return below ? Box({ flexDirection: "column", children: [mine, below] }) : mine;
}
