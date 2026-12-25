import { safeParse } from 'valibot';
import {
  EDITOR_PATH, EDITOR_PROTOCOL, EditorError, EditorResponseSchema,
  type EditorAdapter, type EditorRequest,
} from '../contract/editor-v1.ts';
import { postManagerRequest } from './adapters.ts';
import { newRequestId } from './request-id.ts';

const envelope = () => ({ protocol: EDITOR_PROTOCOL, requestId: newRequestId() } as const);

async function exchange(request: EditorRequest) {
  try {
    const value = await postManagerRequest(`./${EDITOR_PATH}`, request);
    const parsed = safeParse(EditorResponseSchema, value);
    if (!parsed.success || parsed.output.requestId !== request.requestId) throw new EditorError('failed');
    const response = parsed.output;
    if (response.status === 'error') throw new EditorError(response.code);
    if (response.operation !== request.operation) throw new EditorError('failed');
    return response;
  } catch (error) {
    throw error instanceof EditorError ? error : new EditorError('failed');
  }
}

export const standaloneEditor: EditorAdapter = {
  async targets() {
    const response = await exchange({ ...envelope(), operation: 'targets' });
    if (response.operation !== 'targets') throw new EditorError('failed');
    return response.data;
  },
  async read(id) {
    const response = await exchange({ ...envelope(), operation: 'read', id });
    if (response.operation !== 'read' || response.data.id !== id) throw new EditorError('failed');
    return response.data;
  },
  async update(data) {
    const response = await exchange({ ...envelope(), operation: 'update', data });
    if (response.operation !== 'update' || response.data.id !== data.id ||
        response.data.revision !== data.expectedRevision + 1 || response.data.document.schema !== data.document.schema) {
      throw new EditorError('failed');
    }
    return response.data;
  },
};
