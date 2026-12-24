import { BaseModel } from "./BaseModel.js";
import db from "../database/knex.js";
import { AppError } from "../utils/AppError.js";
import type {
  CreateDocumentTypeInput,
  DocumentType,
  UpdateDocumentTypeInput,
} from "../schemas/verification.schema.js";

export type DocumentTypeRow = DocumentType;

// A removed type (deletedAt set) stays in the table so the documents filed under it keep their history,
// but it is no longer offered for upload, required, or counted towards a driver's approval.
export class DocumentTypeModel extends BaseModel<DocumentTypeRow> {
  protected readonly tableName = "documentTypes";
  protected readonly primaryKey = "id";

  private get current() {
    return this.table.whereNull("deletedAt");
  }

  async getAllTypes({ includeRemoved = false } = {}): Promise<DocumentTypeRow[]> {
    return (includeRemoved ? this.table : this.current).orderBy("id", "asc");
  }

  async getRequiredTypes(): Promise<DocumentTypeRow[]> {
    return this.current.where({ isRequired: true }).orderBy("id", "asc");
  }

  async findCurrentById(id: number): Promise<DocumentTypeRow | undefined> {
    return this.current.where({ id }).first();
  }

  async createType(input: CreateDocumentTypeInput & { code: string }): Promise<DocumentTypeRow> {
    try {
      return await this.insert(input as Partial<DocumentTypeRow>);
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 409) {
        throw AppError.conflict(`A document type with code ${input.code} already exists`);
      }
      throw err;
    }
  }

  async updateType(
    id: number,
    input: UpdateDocumentTypeInput,
  ): Promise<DocumentTypeRow | undefined> {
    const [row] = await this.current
      .where({ id })
      .update({ ...input, updatedAt: db.fn.now() })
      .returning("*");
    return row;
  }

  async removeType(id: number): Promise<DocumentTypeRow | undefined> {
    const now = db.fn.now();
    const [row] = await this.current
      .where({ id })
      .update({ deletedAt: now, updatedAt: now })
      .returning("*");
    return row;
  }
}

export const documentTypeModel = new DocumentTypeModel();
