# Repository orchestrators

The machine workspace provides one `OrchestratorStore` per window. Its sidebar entry reads a bounded attention page at startup, on project selection, and on decision invalidation. The open list and selected detail follow the existing navigation observer. The store releases invisible pages and discards stale scope or selection replies. Opening a worker keeps its originating feature available in the header.

Chat reuses the normal session client, composer, queue, steering, native-agent inspector and turn review. Tasks shows the orchestrator's task and subtask records, including preparation failures. Decisions opens a question with its answer controls and a link to the exact context revision. Answered decisions retain the user's choice and delivery state. The artefact store owns document leases and releases them on navigation.

The production entry uses the optional `orchestrators` engine capability. For the connected preview and native interaction scenario, see [the repository orchestrator guide](../../../../../docs/repository-orchestrators.md).
