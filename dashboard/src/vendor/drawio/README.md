# draw.io static viewer

Unmodified local viewer from https://github.com/jgraph/drawio, commit
`744cb5420fdf126efd7a09b1d7082ca3e12c0841`:
`src/main/webapp/js/viewer-static.min.js`. The upstream Apache-2.0 license is
included as `LICENSE`; embedded third-party notices remain in the source.

Served as static `.js.txt` assets, fetched on demand and executed only inside a sandboxed opaque-origin
iframe. Document XML never goes to diagrams.net. Its CSP denies network access;
external images, fonts, links, dynamically fetched stencils and math resources
are intentionally unavailable. Standard bundled shapes, compressed/uncompressed
diagrams and multiple pages use the upstream viewer.

Official self-hosting instructions:
https://www.drawio.com/docs/integrations/atlassian/confluence/customise/configure-javascript-viewer-drawio-confluence-server/

Mermaid export also loads unmodified `drawio-elk.min.js` and
`drawio-mermaid.min.js` from draw.io commit
`44dc33fb1ec64c9675b4346e667191a4e0de24de`
(`src/main/webapp/js/elk/` and `src/main/webapp/js/mermaid/`).
The bundles run with the viewer in a separate, network-blocked iframe only when
an editable draw.io export is requested.
