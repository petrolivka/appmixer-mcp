import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppmixerClient } from '../client.js';
import { ApiError } from '../errors.js';
import { safeHandler, textResult, truncate } from '../format.js';

/**
 * Knowledge bases (toolset `knowledge`): the user's own document collections
 * that flows search for retrieval-augmented generation. Served by core's
 * knowledgebase system plugin (core 6.6+), which embeds through the tenant's
 * configured model.
 */

/** Largest document ingest_knowledge sends; core has its own, configurable limit on top. */
export const MAX_INGEST_BYTES = 20 * 1024 * 1024;

const CHUNK_TEXT_CHARS = 2_000;

function notEnabled(err: unknown): never {
    if (err instanceof ApiError && err.status === 404) {
        // The plugin answers 404 "Knowledgebase not found." for an unknown ID; any other 404 means
        // the routes are not there at all.
        if (/Knowledgebase not found/i.test(JSON.stringify(err.body ?? ''))) {
            throw new Error('No such knowledge base (or it belongs to another user); see list_knowledge_bases.');
        }
        throw new Error('Knowledge bases are not available on this tenant: they need Appmixer core 6.6 or ' +
            'newer with the knowledgebase plugin enabled.');
    }
    if (err instanceof ApiError && err.status === 502) {
        throw new Error('The tenant\'s embedding service is unavailable or not configured; try again later ' +
            'or ask the administrator to check the knowledgebase plugin configuration.');
    }
    throw err;
}

/** A search hit with its text shortened; the vector and internals are left out. */
export function describeHit(hit: Record<string, unknown>) {
    const { embedding: _e, vector: _v, ingestionId: _i, ...rest } = hit;
    for (const key of ['text', 'content', 'chunk']) {
        if (typeof rest[key] === 'string') rest[key] = truncate(rest[key] as string, CHUNK_TEXT_CHARS);
    }
    return rest;
}

const knowledgeBaseId = z.string().min(1).describe('The knowledge base\'s ID (see list_knowledge_bases).');

export function registerKnowledgeTools(server: McpServer, client: AppmixerClient): void {

    const kb = <A>(handler: (args: A) => Promise<ReturnType<typeof textResult>>) =>
        safeHandler<A>(args => handler(args).catch(notEnabled));

    server.registerTool('list_knowledge_bases', {
        title: 'List Knowledge Bases',
        description: 'List your knowledge bases: document collections that flows search to answer ' +
            'with your own content (retrieval-augmented generation). Give knowledge_base_id for one ' +
            'with its document and chunk counts.',
        inputSchema: {
            knowledge_base_id: z.string().optional().describe('Show this one in detail.'),
            limit: z.number().int().min(1).max(100).default(50),
            offset: z.number().int().min(0).default(0)
        },
        annotations: { readOnlyHint: true }
    }, kb(async ({ knowledge_base_id, limit, offset }) => {
        if (knowledge_base_id) {
            return textResult(await client.getKnowledgebase(knowledge_base_id));
        }
        const { items, total } = await client.listKnowledgebases(limit, offset);
        return textResult({ total, returned: items.length, offset, knowledgeBases: items });
    }));

    server.registerTool('create_knowledge_base', {
        title: 'Create Knowledge Base',
        description: 'Create an empty knowledge base. Fill it with ingest_knowledge.',
        inputSchema: {
            name: z.string().min(1).describe('A name unique among your knowledge bases.'),
            description: z.string().optional().describe('What it contains; flows and people see it.')
        },
        annotations: { destructiveHint: false }
    }, kb(async ({ name, description }) => textResult(await client.createKnowledgebase({ name, description }))));

    server.registerTool('update_knowledge_base', {
        title: 'Update Knowledge Base',
        description: 'Rename a knowledge base or change its description. Its documents stay.',
        inputSchema: {
            knowledge_base_id: knowledgeBaseId,
            name: z.string().min(1).optional(),
            description: z.string().optional()
        },
        annotations: { destructiveHint: false, idempotentHint: true }
    }, kb(async ({ knowledge_base_id, name, description }) => {
        if (name === undefined && description === undefined) {
            throw new Error('Nothing to change: give name or description.');
        }
        return textResult(await client.updateKnowledgebase(knowledge_base_id, { name, description }));
    }));

    server.registerTool('delete_knowledge_base', {
        title: 'Delete Knowledge Base',
        description: 'Delete a knowledge base with all its documents. Flows that search it stop ' +
            'finding anything. This cannot be undone; confirm with the user first.',
        inputSchema: { knowledge_base_id: knowledgeBaseId },
        annotations: { destructiveHint: true }
    }, kb(async ({ knowledge_base_id }) => textResult({
        knowledgeBaseId: knowledge_base_id,
        ...(await client.deleteKnowledgebase(knowledge_base_id))
    })));

    server.registerTool('ingest_knowledge', {
        title: 'Add Document to Knowledge Base',
        description: 'Add a document to a knowledge base: Appmixer converts it to text, splits it into ' +
            'chunks and embeds them. Supported: text, Markdown, HTML, CSV, PDF, Word (docx), Excel, ' +
            'PowerPoint, EPUB and ZIP archives of these; the file name\'s extension decides how it is ' +
            'read. Give the content as text, as base64, or file_id of a file in Appmixer\'s file ' +
            'storage (see list_files). Adding the same source again REPLACES that document, so ' +
            'updated documents do not pile up. Large documents can take a minute.',
        inputSchema: {
            knowledge_base_id: knowledgeBaseId,
            filename: z.string().min(1).optional()
                .describe('With content or content_base64: the document\'s file name, e.g. "pricing.md".'),
            content: z.string().optional().describe('The document as text (UTF-8).'),
            content_base64: z.string().optional().describe('The document, base64-encoded (PDF, docx, ...).'),
            file_id: z.string().optional().describe('Or a file in Appmixer\'s file storage.'),
            source: z.string().max(1000).optional()
                .describe('Identifies the document in the knowledge base; defaults to the file name.')
        },
        annotations: { destructiveHint: false, idempotentHint: true }
    }, kb(async ({ knowledge_base_id, filename, content, content_base64, file_id, source }) => {
        const given = [content, content_base64, file_id].filter(value => value !== undefined).length;
        if (given !== 1) {
            throw new Error('Give exactly one of content, content_base64 and file_id.');
        }
        let name = filename;
        let data: Buffer;
        if (file_id) {
            const [metadata, download] = await Promise.all([
                client.getFileMetadata(file_id),
                client.downloadFile(file_id)
            ]);
            name = name ?? String(metadata.filename ?? metadata.name ?? file_id);
            data = download.data;
        } else {
            if (!name) throw new Error('Give filename with content or content_base64: its extension decides how it is read.');
            data = content !== undefined ? Buffer.from(content, 'utf8') : Buffer.from(content_base64 as string, 'base64');
        }
        if (data.length > MAX_INGEST_BYTES) {
            throw new Error(`The document is ${data.length} bytes; ingest_knowledge takes up to ${MAX_INGEST_BYTES}.`);
        }
        if (!data.length) throw new Error('The document is empty.');
        const result = await client.ingestKnowledgebase(knowledge_base_id, name as string, data, source);
        return textResult({
            knowledgeBaseId: knowledge_base_id,
            ...result,
            note: result.superseded
                ? 'A newer upload of the same source finished first and was kept; this one was dropped.'
                : result.stored === 0
                    ? 'Nothing was stored: the document had no readable text. See messages.'
                    : undefined
        });
    }));

    server.registerTool('search_knowledge', {
        title: 'Search Knowledge Base',
        description: 'Search a knowledge base by meaning: returns the chunks most similar to the ' +
            'question, best first, with their source and a similarity score (cosine, up to 1). ' +
            'Use it to check what a flow\'s retrieval step will find.',
        inputSchema: {
            knowledge_base_id: knowledgeBaseId,
            query: z.string().min(1).max(20_000).describe('A question or a passage to find similar text to.'),
            top_k: z.number().int().min(1).max(50).default(5)
        },
        annotations: { readOnlyHint: true }
    }, kb(async ({ knowledge_base_id, query, top_k }) => {
        const { results } = await client.searchKnowledgebase(knowledge_base_id, query, top_k);
        return textResult({
            returned: results.length,
            results: results.map(describeHit),
            note: results.length ? undefined : 'Nothing found: the knowledge base may be empty (see list_knowledge_bases).'
        });
    }));
}
