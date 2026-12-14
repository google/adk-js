# Retrieval

## Overview

A grounded question-answering agent built on `LlamaIndexRetrieval`. The model
sends one natural-language `query`, the framework runs the retrieval
client-side, and the model sees only the chunk the retriever picked — never the
corpus.

The sample ships one corpus as an array in the file rather than an index,
because `LlamaIndexRetrieval` accepts any object with a `retrieve(query)`
method. That keeps the sample runnable without the optional `llamaindex`
package. `FilesRetrieval`, the subclass that does need it, indexes `data/`,
which also ships with the sample, and is skipped with a note when the optional
packages are absent — so the sample runs either way.

`data/` holds the same two documents adk-python's
`contributing/samples/integrations/files_retrieval_agent` indexes, with the
statements that named Python corrected.

## Sample Inputs

- `how long do I have to file an expense report?`

- `what laptop am I entitled to?`

- `who approves international travel?`

  _Three policies mention approval. The tool answers with the text of the single
  highest-scoring node, matching adk-python, so the answer comes from whichever
  chunk `KeywordRetriever` ranks first._

- `what agent types does ADK support?`

  _Answered by `search_documents` from `data/`, once the optional packages are
  installed. Without them the agent says it does not know._

## Graph

```mermaid
graph TD
    HandbookAssistant[handbook_assistant] -->|calls| Handbook(employee_handbook)
    HandbookAssistant -.->|optional| Files(search_documents)
```

The dotted edge is present once the optional peer dependencies (`llamaindex`,
`@llamaindex/readers`, and `@llamaindex/google`) are installed. Without them
the agent runs with `employee_handbook` alone.

## How To

**A retriever is any object with `retrieve`.** `LlamaIndexRetrieval` types its
retriever structurally and nothing in the module imports `llamaindex`, so a
hand-written class satisfies it.

```ts
class KeywordRetriever implements LlamaIndexRetriever {
  async retrieve(query: string): Promise<LlamaIndexNodeWithScore[]> {
    // score every entry, then sort
  }
}
```

**Sort your results.** The tool returns the first node, not the best one — it
trusts the retriever's ordering and never re-ranks. A retriever that returns
results unsorted decides the answer by accident.

```ts
    .sort((a, b) => b.score - a.score);
```

**The description is the routing signal.** It is the only thing the model has to
decide whether to call the tool, so it states what the corpus contains rather
than naming the tool again.

## How To Run

Requires an API key, because the agent calls a live model. Nothing else.

```bash
export GEMINI_API_KEY=...
npm run sample -- samples/tools/retrieval/agent.ts
```

## Configuration

The sample is self-contained. `employee_handbook` reads a corpus declared in
`agent.ts`, and `search_documents` indexes `data/`, which ships beside the
agent. Both work out of the box.

| Setting               | Default                  | What it changes                                                                              |
| --------------------- | ------------------------ | -------------------------------------------------------------------------------------------- |
| `GEMINI_API_KEY`      | none, required           | The model the agent calls.                                                                   |
| `ADK_SAMPLE_DOCS_DIR` | `data/` beside the agent | The directory `search_documents` indexes. Point it at your own files to search them instead. |

### The two tools, and why there are two

`employee_handbook` uses `LlamaIndexRetrieval` over a hand-written retriever,
so it demonstrates the interface without any index at all. `search_documents`
uses `FilesRetrieval`, which builds a real vector index from a directory.

Only the second needs anything installed:

```bash
npm install llamaindex @llamaindex/readers @llamaindex/google
```

Those are peer dependencies of `FilesRetrieval`, not of `@google/adk`. When you
omit `embeddingModel` and have not set LlamaIndex's global `Settings.embedModel`,
`FilesRetrieval.create` loads `GeminiEmbedding` with
`'gemini-embedding-2-preview'` and `embedBatchSize = 1` from
`@llamaindex/google`; you can also configure `Settings.embedModel` or pass a
LlamaIndexTS `BaseEmbedding` instance (such as `OpenAIEmbedding` or
`GeminiEmbedding`) via `embeddingModel`. Without the optional packages the
sample prints a line saying `search_documents` is off and runs with
`employee_handbook` alone, so the interesting half is never blocked by a package
you have not installed.

To type-check the sample, run `npm run ts:check:samples`.

### Changing the corpus

To search your own documents, point `ADK_SAMPLE_DOCS_DIR` at a directory:

```bash
export ADK_SAMPLE_DOCS_DIR=/path/to/your/docs
```

To change what `employee_handbook` knows, edit the `HANDBOOK` array in
`agent.ts`. It is deliberately three strings rather than a file, so the
retriever interface stays the subject.

## Related Guides

- [LlamaIndexRetrieval](../../../docs/guides/tools/retrieval/llama_index_retrieval/index.md) - The class this sample is built on.
- [FilesRetrieval](../../../docs/guides/tools/retrieval/files_retrieval/index.md) - The optional half, and its peer dependencies.
- [BaseRetrievalTool](../../../docs/guides/tools/retrieval/base_retrieval_tool/index.md) - How client-side retrieval differs from `VertexRagRetrievalTool`.
