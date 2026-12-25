import * as v from 'valibot';

export const EDITOR_PROTOCOL = 'remakelive.manager-editor/v1';
export const EDITOR_PATH = 'manager-api/editor/v1/request';
export const MAX_EDITABLE_RECORDS = 16;
const themes = ['light', 'dark', 'system'] as const;
const maxTitle = 512;
const maxRevision = 9007199254740991;
const title = v.pipe(v.string(), v.regex(/^[^\x00\p{Surrogate}]*$/u), v.check(text =>
  /[^\p{White_Space}]/u.test(text) && Array.from(text).length <= maxTitle));

export const editorForms = {
  'preferences/v1': {
    title: 'Preferences',
    type: 'object',
    properties: {
      theme: { type: 'string', title: 'Theme', enum: [...themes] },
      reduced_motion: { type: 'boolean', title: 'Reduced motion' },
    },
    required: ['theme', 'reduced_motion'],
  },
  'task/v1': {
    title: 'Task',
    type: 'object',
    properties: {
      title: { type: 'string', title: 'Task title', minLength: 1, maxLength: maxTitle },
      done: { type: 'boolean', title: 'Completed' },
    },
    required: ['title', 'done'],
  },
};

export const RecordIdSchema = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/));
export const DocumentKindSchema = v.picklist(['preferences/v1', 'task/v1']);
const revision = v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(maxRevision));
const expectedRevision = v.pipe(revision, v.maxValue(maxRevision - 1));

export const EditableDocumentSchema = v.variant('schema', [
  v.strictObject({ schema: v.literal('preferences/v1'), theme: v.picklist(themes), reduced_motion: v.boolean() }),
  v.strictObject({ schema: v.literal('task/v1'), title, done: v.boolean() }),
]);
export const EditableRecordSchema = v.strictObject({
  id: RecordIdSchema, revision, document: EditableDocumentSchema,
});
export const EditableTargetsSchema = v.pipe(v.array(v.strictObject({
  id: RecordIdSchema, schema: DocumentKindSchema,
})), v.maxLength(MAX_EDITABLE_RECORDS), v.check(rows => new Set(rows.map(row => row.id)).size === rows.length));

export const UpdateSchema = v.strictObject({
  id: RecordIdSchema, expectedRevision, document: EditableDocumentSchema,
});

const envelope = {
  protocol: v.literal(EDITOR_PROTOCOL),
  requestId: v.pipe(v.string(), v.regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)),
};
export const EditorRequestSchema = v.variant('operation', [
  v.strictObject({ ...envelope, operation: v.literal('targets') }),
  v.strictObject({ ...envelope, operation: v.literal('read'), id: RecordIdSchema }),
  v.strictObject({ ...envelope, operation: v.literal('update'), data: UpdateSchema }),
]);
export const EditorResponseSchema = v.variant('status', [
  v.strictObject({ ...envelope, status: v.literal('ok'), operation: v.literal('targets'), data: EditableTargetsSchema }),
  v.strictObject({ ...envelope, status: v.literal('ok'), operation: v.literal('read'), data: EditableRecordSchema }),
  v.strictObject({ ...envelope, status: v.literal('ok'), operation: v.literal('update'), data: EditableRecordSchema }),
  v.strictObject({
    ...envelope, status: v.literal('error'),
    code: v.picklist(['unavailable', 'unauthorized', 'conflict', 'invalid', 'missing', 'failed']),
  }),
]);

export type EditableDocument = v.InferOutput<typeof EditableDocumentSchema>;
export type EditableRecord = v.InferOutput<typeof EditableRecordSchema>;
export type EditableTarget = v.InferOutput<typeof EditableTargetsSchema>[number];
export type Update = v.InferOutput<typeof UpdateSchema>;
export type EditorRequest = v.InferOutput<typeof EditorRequestSchema>;
export type EditorResponse = v.InferOutput<typeof EditorResponseSchema>;
type EditorErrorCode = Extract<EditorResponse, { status: 'error' }>['code'];

export class EditorError extends Error {
  readonly code: EditorErrorCode;
  constructor(code: EditorErrorCode) {
    super(code);
    this.code = code;
  }
}

export interface EditorAdapter {
  targets(): Promise<EditableTarget[]>;
  read(id: string): Promise<EditableRecord>;
  update(change: Update): Promise<EditableRecord>;
}
