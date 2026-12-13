import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { expect, test } from './fixtures';
import { freePort, mcpClient, textOf, type Content } from './mcp-client';

// What the MCP `screenshot` tool does on a PDF that Chrome shows in its own PDF viewer. The viewer
// is an extension page (chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai) wrapping an
// out-of-process <embed>, so a capture of that tab may be refused or come back blank. The test
// records which, and the message, rather than assuming one outcome.

function tinyPdf(): Buffer {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length 60 >>\nstream\nBT /F1 24 Tf 40 100 Td (Palinurus PDF test) Tj ET\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

test('screenshot on a PDF in Chrome\'s PDF viewer: record whether it is taken or refused', async ({ openPanel }) => {
  const pdf = tinyPdf();
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/doc.pdf')) return void res.writeHead(200, { 'Content-Type': 'application/pdf' }).end(pdf);
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>start</title><p>start</p>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const { page, target } = await openPanel(origin + '/', { bridge: { enabled: true, port, token } });
  const client = await mcpClient('claude-code', port, token);
  try {
    await expect(page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
    await target.goto(origin + '/doc.pdf');
    await target.waitForTimeout(2000);
    const url = target.url();
    const pageText = textOf(await client.callTool({ name: 'get_page', arguments: {} }));
    const result = await client.callTool({ name: 'screenshot', arguments: {} });
    const content = result.content as Content;
    const image = content.find((c) => c.type === 'image');
    const finding = {
      tabUrl: url,
      getPage: pageText.slice(0, 300),
      isError: result.isError === true,
      text: content.filter((c) => c.type === 'text').map((c) => c.text).join(' | ').slice(0, 500),
      imageBytes: image?.data?.length ?? 0,
    };
    if (image?.data && process.env.SHOT_DIR) writeFileSync(`${process.env.SHOT_DIR}/pdf-viewer.jpg`, Buffer.from(image.data, 'base64'));
    console.log('PDF_VIEWER_FINDING ' + JSON.stringify(finding));
    expect(url).toContain('/doc.pdf');
    // Either outcome is acceptable here; a refusal must say why, a capture must carry an image.
    if (finding.isError) expect(finding.text.length).toBeGreaterThan(0);
    else expect(finding.imageBytes).toBeGreaterThan(1000);
  } finally {
    await client.close().catch(() => {});
    server.close();
  }
});
