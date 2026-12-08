// Live E2E for knowledge bases through the MCP server, as the regular CI user:
// create -> ingest a Markdown document -> detail -> search -> re-ingest the
// same source (replaces it) -> ingest from Appmixer file storage -> rename ->
// delete. Skips itself when the tenant has no knowledgebase plugin (core < 6.6
// or the plugin disabled). Everything it creates is deleted in `finally`.
// Embedding costs a few calls to the tenant's embedding model.
// Requires APPMIXER_* env vars.
// Usage: node test/e2e-knowledge.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/index.js'],
    env: { ...process.env, TOOLS: 'knowledge,data' },
    stderr: 'inherit'
});
const client = new Client({ name: 'e2e-knowledge', version: '1.0.0' });
await client.connect(transport);

const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content?.[0]?.text ?? '';
    if (result.isError) throw new Error(`${name} failed: ${text}`);
    console.log(`-- ${name}: ${text.slice(0, 200).replace(/\n/g, ' ')}`);
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
};
const assert = (condition, message) => {
    if (!condition) throw new Error(message);
};

const probe = await client.callTool({ name: 'list_knowledge_bases', arguments: { limit: 1 } });
if (probe.isError) {
    const text = probe.content?.[0]?.text ?? '';
    if (/not available on this tenant/.test(text)) {
        console.log(`Knowledge bases are not available on this tenant; skipping. (${text})`);
        await client.close();
        process.exit(0);
    }
    throw new Error(`list_knowledge_bases failed: ${text}`);
}

const stamp = Date.now();
const created = await call('create_knowledge_base', { name: `mcp-e2e-${stamp}`, description: 'appmixer-mcp E2E' });
const kbId = created.knowledgebaseId ?? created.id;
assert(kbId, `create_knowledge_base returned no id: ${JSON.stringify(created)}`);
let uploadedFileId;
try {
    const doc = [
        '# Zephyr support handbook',
        '',
        'The Zephyr Pro plan costs 49 euros per month and includes priority support.',
        'Refunds are possible within 14 days of purchase.',
        'Support is reachable on weekdays from 9:00 to 17:00 Prague time.'
    ].join('\n');
    const first = await call('ingest_knowledge', {
        knowledge_base_id: kbId, filename: 'handbook.md', content: doc, source: 'handbook'
    });
    assert(first.stored > 0 && first.source === 'handbook', `ingest_knowledge: ${JSON.stringify(first)}`);

    const detail = await call('list_knowledge_bases', { knowledge_base_id: kbId });
    assert(detail.documentCount === 1 && detail.embeddingCount === first.stored,
        `detail after one document: ${JSON.stringify(detail)}`);

    const found = await call('search_knowledge', { knowledge_base_id: kbId, query: 'How much does the Pro plan cost?', top_k: 3 });
    assert(found.returned > 0 && /49 euros/.test(JSON.stringify(found.results[0])),
        `search_knowledge did not find the price: ${JSON.stringify(found)}`);

    // The same source again replaces the document instead of adding a second copy.
    const again = await call('ingest_knowledge', {
        knowledge_base_id: kbId, filename: 'handbook.md', content: `${doc}\nPhone support costs extra.`, source: 'handbook'
    });
    assert(again.replaced === first.stored, `re-ingest did not replace: ${JSON.stringify(again)}`);

    // From Appmixer file storage: the file name is the source.
    const csv = 'question,answer\nWho answers on weekends?,Nobody: support is closed on weekends.\n';
    const uploaded = await call('upload_file', { filename: `mcp-e2e-${stamp}.csv`, content: csv });
    uploadedFileId = uploaded.fileId;
    const fromFile = await call('ingest_knowledge', { knowledge_base_id: kbId, file_id: uploadedFileId });
    assert(fromFile.stored > 0 && fromFile.source === `mcp-e2e-${stamp}.csv`, `ingest from file: ${JSON.stringify(fromFile)}`);

    const both = await call('list_knowledge_bases', { knowledge_base_id: kbId });
    assert(both.documentCount === 2, `two documents expected: ${JSON.stringify(both)}`);

    const renamed = await call('update_knowledge_base', { knowledge_base_id: kbId, name: `mcp-e2e-${stamp}-renamed` });
    assert(renamed.name === `mcp-e2e-${stamp}-renamed`, `update_knowledge_base: ${JSON.stringify(renamed)}`);

    const unknown = await client.callTool({ name: 'search_knowledge', arguments: { knowledge_base_id: '000000000000000000000000', query: 'x' } });
    assert(unknown.isError && /No such knowledge base/.test(unknown.content[0].text), `unknown id: ${unknown.content[0].text}`);
} finally {
    if (uploadedFileId) await call('delete_file', { file_id: uploadedFileId }).catch(err => console.error(`!! ${err.message}`));
    await call('delete_knowledge_base', { knowledge_base_id: kbId });
}
const { knowledgeBases } = await call('list_knowledge_bases', { limit: 100 });
assert(!knowledgeBases.some(kb => (kb.knowledgebaseId ?? kb.id) === kbId), 'knowledge base still listed after delete');

await client.close();
console.log('E2E KNOWLEDGE OK');
