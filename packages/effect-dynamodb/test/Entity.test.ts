import { describe, expect, it } from "@effect/vitest"
import { DateTime, Duration, Effect, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"

/**
 * Fixed instant used by timestamp-encoding tests. `it.effect` runs under a
 * `TestClock` frozen at epoch 0; advancing it to a known instant makes the
 * library's `DateTime.now`-backed timestamps deterministic and exactly
 * assertable (2024-06-01T00:00:00.000Z).
 */
const FROZEN_MS = 1_717_200_000_000
const FROZEN_SECONDS = 1_717_200_000

import * as DynamoModel from "@effect-dynamodb/schema/DynamoModel.js"
import * as DynamoSchema from "@effect-dynamodb/schema/DynamoSchema.js"
import {
  DynamoError,
  type TransactionOverflow,
  type ValidationError,
} from "@effect-dynamodb/schema/Errors.js"
import { beforeEach, vi } from "vitest"
import type { DynamoClientService } from "../src/DynamoClient.js"
import * as Entity from "../src/Entity.js"
import { createConditionOps, type Expr } from "../src/internal/Expr.js"
import { createPathBuilder } from "../src/internal/PathBuilder.js"
import { toAttributeMap } from "../src/Marshaller.js"
import * as Query from "../src/Query.js"
import * as Table from "../src/Table.js"
import {
  applyUpdate,
  awsTransactionCanceled,
  awsValidationException,
  DDB_ITEM_SIZE,
  DDB_ITEM_SIZE_UPDATE,
  DDB_PARTITION_KEY_AWS,
  DDB_SORT_KEY_LOCAL,
  DDB_TABLE_KEY_SIZE_LOCAL,
  DDB_TOO_MANY_ITEMS,
  ddbEmptyIn,
  ddbTooManyOperators,
  mockDynamoClientLayer,
} from "./helpers/MockDynamoClient.js"

/**
 * The attributes a guarded Update SETs, by name — the read-then-write update
 * branch writes an Update of what changed, not a Put of the whole item (#133).
 */
const updateSets = (update: Parameters<typeof applyUpdate>[1]) => applyUpdate({}, update)!

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const AppSchema = DynamoSchema.make({ name: "myapp", version: 1 })
const MainTable = Table.make({ schema: AppSchema })

/** Configure inline entities for testing (not registered via Table.make) */
const withConfig = <E extends { _configure: Function }>(entity: E): E => {
  entity._configure(AppSchema, MainTable.Tag)
  return entity
}

class User extends Schema.Class<User>("User")({
  userId: Schema.String,
  email: Schema.String,
  displayName: Schema.NonEmptyString,
  role: Schema.Literals(["admin", "member"]),
}) {}

class UserWithImmutable extends Schema.Class<UserWithImmutable>("UserWithImmutable")({
  userId: Schema.String,
  email: Schema.String,
  displayName: Schema.NonEmptyString,
  createdBy: Schema.String,
}) {}

const UserWithImmutableModel = DynamoModel.configure(UserWithImmutable, {
  createdBy: { immutable: true },
})

class SimpleItem extends Schema.Class<SimpleItem>("SimpleItem")({
  itemId: Schema.String,
  name: Schema.String,
  nickname: Schema.optional(Schema.String),
}) {}

// ---------------------------------------------------------------------------
// Mock DynamoClient for operation tests
// ---------------------------------------------------------------------------

const mockPutItem = vi.fn()
const mockGetItem = vi.fn()
const mockDeleteItem = vi.fn()
const mockUpdateItem = vi.fn()
const mockQuery = vi.fn()
const mockTransactWriteItems = vi.fn()

/**
 * A write releases a unique sentinel only if the item owns it (#133), which it
 * reads first (`ProjectionExpression: "#epk, #esk"`). Unless a test answers
 * that read itself, the sentinel is owned by the item the write last read.
 */
let lastItemKey: Record<string, unknown> | undefined
const isOwnershipRead = (input: { readonly ProjectionExpression?: string | undefined }) =>
  input.ProjectionExpression === "#epk, #esk"

const getItemThroughMock: DynamoClientService["getItem"] = (input) =>
  Effect.tryPromise({
    try: async () => {
      if (!isOwnershipRead(input)) lastItemKey = input.Key
      const answered = await mockGetItem(input)
      if (answered !== undefined || !isOwnershipRead(input) || lastItemKey === undefined) {
        return answered ?? {}
      }
      return { Item: { _entity_pk: lastItemKey.pk, _entity_sk: lastItemKey.sk } }
    },
    catch: (e) => new DynamoError({ operation: "GetItem", cause: e }),
  }) as any
/** An unanswered query finds nothing (a put of a missing retain item looks for its history). */
const queryThroughMock: DynamoClientService["query"] = (input) =>
  Effect.tryPromise({
    try: async () => (await mockQuery(input)) ?? { Items: [] },
    catch: (e) => new DynamoError({ operation: "Query", cause: e }),
  })

const TestDynamoClient = mockDynamoClientLayer({
  putItem: (input) =>
    Effect.tryPromise({
      try: () => mockPutItem(input),
      catch: (e) => new DynamoError({ operation: "PutItem", cause: e }),
    }),
  getItem: getItemThroughMock,
  deleteItem: (input) =>
    Effect.tryPromise({
      try: () => mockDeleteItem(input),
      catch: (e) => new DynamoError({ operation: "DeleteItem", cause: e }),
    }),
  updateItem: (input) =>
    Effect.tryPromise({
      try: () => mockUpdateItem(input),
      catch: (e) => new DynamoError({ operation: "UpdateItem", cause: e }),
    }),
  query: queryThroughMock,
  transactWriteItems: (input) =>
    Effect.tryPromise({
      try: () => mockTransactWriteItems(input),
      catch: (e) => new DynamoError({ operation: "TransactWriteItems", cause: e }),
    }),
})

const TestTableConfig = MainTable.layer({ name: "test-table" })
const TestLayer = Layer.merge(TestDynamoClient, TestTableConfig)

/**
 * Layer fixture for issue #51 — pins {@link Table.TableConfig.ttlAttributeName}
 * to `"ttl"` instead of the `"_ttl"` default. Used by the lifecycle tests that
 * assert TTL writes target the configured attribute name.
 */
const TestTableConfigCustomTtl = MainTable.layer({ name: "test-table", ttlAttributeName: "ttl" })
const TestLayerCustomTtl = Layer.merge(TestDynamoClient, TestTableConfigCustomTtl)

// ---------------------------------------------------------------------------
// Entity.make() basics
// ---------------------------------------------------------------------------

describe("Entity", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    lastItemKey = undefined
  })

  describe("make", () => {
    it("creates an entity with correct entityType and model", () => {
      const UserEntity = Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
      })

      expect(UserEntity._tag).toBe("Entity")
      expect(UserEntity.entityType).toBe("User")
      expect(UserEntity.model).toBe(User)
    })

    it("stores index definitions", () => {
      const UserEntity = Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        indexes: {
          byEmail: {
            name: "gsi1",
            pk: { field: "gsi1pk", composite: ["email"] },
            sk: { field: "gsi1sk", composite: [] },
          },
        },
      })

      expect(UserEntity.indexes.primary.pk.field).toBe("pk")
      expect(UserEntity.indexes.primary.pk.composite).toEqual(["userId"])
      expect(UserEntity.indexes.byEmail.index).toBe("gsi1")
      expect(UserEntity.indexes.byEmail.pk.composite).toEqual(["email"])
    })

    it("stores timestamps config", () => {
      const UserEntity = Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
      })

      expect(UserEntity.timestamps).toBe(true)
      expect(UserEntity.systemFields.createdAt).toBe("createdAt")
      expect(UserEntity.systemFields.updatedAt).toBe("updatedAt")
    })

    it("throws if primary index has no composite attributes in pk or sk", () => {
      expect(() =>
        Entity.make({
          model: User,
          entityType: "User",
          // eslint-disable-next-line @typescript-eslint/no-unsafe-argument -- bypass compile-time check for runtime test
          primaryKey: {
            pk: { field: "pk", composite: [] },
            sk: { field: "sk", composite: [] },
          } as any,
        }),
      ).toThrow("[EDD-9001]")
    })

    it("allows primary index with empty pk composite if sk has composites", () => {
      expect(() =>
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: [] },
            sk: { field: "sk", composite: ["userId"] },
          },
        }),
      ).not.toThrow()
    })

    it("stores versioned config", () => {
      const UserEntity = Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        versioned: true,
      })

      expect(UserEntity.versioned).toBe(true)
      expect(UserEntity.systemFields.version).toBe("version")
    })

    it("stores softDelete config", () => {
      const UserEntity = Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        softDelete: true,
      })

      expect(UserEntity.softDelete).toBe(true)
    })

    it("stores unique constraint config", () => {
      const UserEntity = Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        unique: { email: ["email"] },
      })

      expect(UserEntity.unique).toEqual({ email: ["email"] })
    })

    it("defaults timestamps, versioned, softDelete, unique to undefined", () => {
      const UserEntity = Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
      })

      expect(UserEntity.timestamps).toBeUndefined()
      expect(UserEntity.versioned).toBeUndefined()
      expect(UserEntity.softDelete).toBeUndefined()
      expect(UserEntity.unique).toBeUndefined()
      expect(UserEntity.systemFields.createdAt).toBeNull()
      expect(UserEntity.systemFields.updatedAt).toBeNull()
      expect(UserEntity.systemFields.version).toBeNull()
    })
  })

  // ---------------------------------------------------------------------------
  // System fields
  // ---------------------------------------------------------------------------

  describe("system fields", () => {
    it("timestamps: true adds createdAt and updatedAt", () => {
      const UserEntity = Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
      })

      expect(UserEntity.systemFields.createdAt).toBe("createdAt")
      expect(UserEntity.systemFields.updatedAt).toBe("updatedAt")
    })

    it("timestamps with custom field names", () => {
      const UserEntity = Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: { created: "registeredAt", updated: "modifiedAt" },
      })

      expect(UserEntity.systemFields.createdAt).toBe("registeredAt")
      expect(UserEntity.systemFields.updatedAt).toBe("modifiedAt")
    })

    it("versioned: true adds version", () => {
      const UserEntity = Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        versioned: true,
      })

      expect(UserEntity.systemFields.version).toBe("version")
    })

    it("versioned with custom field name", () => {
      const UserEntity = Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        versioned: { field: "revision" },
      })

      expect(UserEntity.systemFields.version).toBe("revision")
    })

    it("versioned with retain option", () => {
      const UserEntity = Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        versioned: { retain: true },
      })

      expect(UserEntity.versioned).toEqual({ retain: true })
      expect(UserEntity.systemFields.version).toBe("version")
    })
  })

  // ---------------------------------------------------------------------------
  // Derived schemas and type extraction
  // ---------------------------------------------------------------------------

  describe("derived schemas", () => {
    const UserEntity = withConfig(
      Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        indexes: {
          byEmail: {
            name: "gsi1",
            pk: { field: "gsi1pk", composite: ["email"] },
            sk: { field: "gsi1sk", composite: [] },
          },
        },
        timestamps: true,
        versioned: true,
      }),
    )

    it("Model schema decodes pure model fields", () => {
      const decode = Schema.decodeUnknownSync(UserEntity.schemas.modelSchema)
      const result = decode({
        userId: "u-1",
        email: "alice@example.com",
        displayName: "Alice",
        role: "admin",
      })
      expect(result).toEqual({
        userId: "u-1",
        email: "alice@example.com",
        displayName: "Alice",
        role: "admin",
      })
    })

    it("Model schema rejects invalid model data", () => {
      const decode = Schema.decodeUnknownSync(UserEntity.schemas.modelSchema)
      expect(() => decode({ userId: "u-1" })).toThrow()
    })

    it("Record schema decodes model + system fields", () => {
      const decode = Schema.decodeUnknownSync(UserEntity.schemas.recordSchema)
      const result = decode({
        userId: "u-1",
        email: "alice@example.com",
        displayName: "Alice",
        role: "admin",
        createdAt: "2024-01-15T00:00:00Z",
        updatedAt: "2024-01-15T00:00:00Z",
        version: 1,
      })
      expect(result.userId).toBe("u-1")
      expect(result.version).toBe(1)
      // createdAt/updatedAt decode to DateTime.Utc objects
      expect(typeof result.createdAt).toBe("object")
    })

    it("Record schema rejects missing system fields", () => {
      const decode = Schema.decodeUnknownSync(UserEntity.schemas.recordSchema)
      expect(() =>
        decode({
          userId: "u-1",
          email: "alice@example.com",
          displayName: "Alice",
          role: "admin",
          // missing createdAt, updatedAt, version
        }),
      ).toThrow()
    })

    it("Input schema is same as model schema", () => {
      const decode = Schema.decodeUnknownSync(UserEntity.schemas.inputSchema)
      const result = decode({
        userId: "u-1",
        email: "alice@example.com",
        displayName: "Alice",
        role: "admin",
      })
      expect(result.userId).toBe("u-1")
    })

    it("Update schema has optional fields minus key composites", () => {
      const decode = Schema.decodeUnknownSync(UserEntity.schemas.updateSchema)

      // Empty update is valid (all optional)
      const empty = decode({})
      expect(empty).toEqual({})

      // Partial update is valid
      const partial = decode({ email: "newemail@example.com" })
      expect(partial).toEqual({ email: "newemail@example.com" })

      // Full update (minus key) is valid
      const full = decode({
        email: "new@example.com",
        displayName: "Bob",
        role: "member",
      })
      expect(full.email).toBe("new@example.com")
      expect(full.displayName).toBe("Bob")
      expect(full.role).toBe("member")
    })

    it("Update schema excludes primary key composites", () => {
      const decode = Schema.decodeUnknownSync(UserEntity.schemas.updateSchema)
      // userId is a pk composite — it should not be accepted as an update field
      // Since the schema uses optional fields, extra fields are stripped during decode
      const result = decode({ userId: "u-2", email: "new@example.com" })
      // userId should not appear in the result
      expect(result).not.toHaveProperty("userId")
    })

    it("Key schema contains only primary key composites", () => {
      const decode = Schema.decodeUnknownSync(UserEntity.schemas.keySchema)
      const result = decode({ userId: "u-1" })
      expect(result).toEqual({ userId: "u-1" })
    })

    it("Key schema rejects missing composites", () => {
      const decode = Schema.decodeUnknownSync(UserEntity.schemas.keySchema)
      expect(() => decode({})).toThrow()
    })

    it("Item schema includes model + system + key attrs + __edd_e__", () => {
      const decode = Schema.decodeUnknownSync(UserEntity.schemas.itemSchema)
      const result = decode({
        userId: "u-1",
        email: "alice@example.com",
        displayName: "Alice",
        role: "admin",
        createdAt: "2024-01-15T00:00:00Z",
        updatedAt: "2024-01-15T00:00:00Z",
        version: 1,
        pk: "$myapp#v1#user#u-1",
        sk: "$myapp#v1#user",
        gsi1pk: "$myapp#v1#user#alice@example.com",
        gsi1sk: "$myapp#v1#user",
        __edd_e__: "User",
      })
      expect(result.pk).toBe("$myapp#v1#user#u-1")
      expect(result.__edd_e__).toBe("User")
      expect(result.userId).toBe("u-1")
    })
  })

  // ---------------------------------------------------------------------------
  // Immutable fields excluded from Update
  // ---------------------------------------------------------------------------

  describe("DynamoModel.configure immutable", () => {
    it("excludes immutable fields from Update schema", () => {
      const ImmutableEntity = withConfig(
        Entity.make({
          model: UserWithImmutableModel,
          entityType: "UserImm",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
        }),
      )

      const decode = Schema.decodeUnknownSync(ImmutableEntity.schemas.updateSchema)

      // Can update email and displayName
      const result = decode({ email: "new@example.com", displayName: "Bob" })
      expect(result.email).toBe("new@example.com")
      expect(result.displayName).toBe("Bob")

      // createdBy (immutable) is stripped from update
      const withImmutable = decode({ createdBy: "should-be-stripped" })
      expect(withImmutable).not.toHaveProperty("createdBy")
    })

    it("includes immutable fields in Model schema", () => {
      const ImmutableEntity = withConfig(
        Entity.make({
          model: UserWithImmutableModel,
          entityType: "UserImm",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
        }),
      )

      const decode = Schema.decodeUnknownSync(ImmutableEntity.schemas.modelSchema)
      const result = decode({
        userId: "u-1",
        email: "a@b.com",
        displayName: "Alice",
        createdBy: "admin",
      })
      expect(result.createdBy).toBe("admin")
    })

    it("includes immutable fields in Input schema", () => {
      const ImmutableEntity = withConfig(
        Entity.make({
          model: UserWithImmutableModel,
          entityType: "UserImm",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
        }),
      )

      const decode = Schema.decodeUnknownSync(ImmutableEntity.schemas.inputSchema)
      const result = decode({
        userId: "u-1",
        email: "a@b.com",
        displayName: "Alice",
        createdBy: "admin",
      })
      expect(result.createdBy).toBe("admin")
    })
  })

  // ---------------------------------------------------------------------------
  // Key extraction
  // ---------------------------------------------------------------------------

  describe("key extraction", () => {
    it("keyAttributes returns primary pk + sk composites", () => {
      const UserEntity = withConfig(
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            byEmail: {
              name: "gsi1",
              pk: { field: "gsi1pk", composite: ["email"] },
              sk: { field: "gsi1sk", composite: [] },
            },
          },
        }),
      )

      // Only primary key composites
      expect(Entity.keyAttributes(UserEntity)).toEqual(["userId"])
    })

    it("keyAttributes includes sk composites when present", () => {
      class TenantUser extends Schema.Class<TenantUser>("TenantUser")({
        tenantId: Schema.String,
        userId: Schema.String,
        name: Schema.String,
      }) {}

      const TenantUserEntity = withConfig(
        Entity.make({
          model: TenantUser,
          entityType: "TenantUser",
          primaryKey: {
            pk: { field: "pk", composite: ["tenantId"] },
            sk: { field: "sk", composite: ["userId"] },
          },
        }),
      )

      const composites = Entity.keyAttributes(TenantUserEntity)
      expect(composites).toContain("tenantId")
      expect(composites).toContain("userId")
    })

    it("keyFieldNames returns all physical key field names", () => {
      const UserEntity = withConfig(
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            byEmail: {
              name: "gsi1",
              pk: { field: "gsi1pk", composite: ["email"] },
              sk: { field: "gsi1sk", composite: [] },
            },
          },
        }),
      )

      const fieldNames = Entity.keyFieldNames(UserEntity)
      expect(fieldNames).toContain("pk")
      expect(fieldNames).toContain("sk")
      expect(fieldNames).toContain("gsi1pk")
      expect(fieldNames).toContain("gsi1sk")
    })

    it("compositeAttributes returns all composite attrs across all indexes", () => {
      const UserEntity = withConfig(
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            byEmail: {
              name: "gsi1",
              pk: { field: "gsi1pk", composite: ["email"] },
              sk: { field: "gsi1sk", composite: [] },
            },
          },
        }),
      )

      const allComposites = Entity.compositeAttributes(UserEntity)
      expect(allComposites).toContain("userId")
      expect(allComposites).toContain("email")
    })
  })

  // ---------------------------------------------------------------------------
  // Index definitions
  // ---------------------------------------------------------------------------

  describe("indexes", () => {
    it("stores multiple indexes including GSIs", () => {
      const UserEntity = withConfig(
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            byEmail: {
              name: "gsi1",
              pk: { field: "gsi1pk", composite: ["email"] },
              sk: { field: "gsi1sk", composite: [] },
            },
            byRole: {
              name: "gsi2",
              pk: { field: "gsi2pk", composite: ["role"] },
              sk: { field: "gsi2sk", composite: ["userId"] },
            },
          },
        }),
      )

      expect(Object.keys(UserEntity.indexes)).toEqual(["primary", "byEmail", "byRole"])
      expect(UserEntity.indexes.byEmail.index).toBe("gsi1")
      expect(UserEntity.indexes.byRole.index).toBe("gsi2")
      expect(UserEntity.indexes.byRole.sk.composite).toEqual(["userId"])
    })

    it("stores collection and type on GSI indexes", () => {
      const UserEntity = withConfig(
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            byTenant: {
              collection: "TenantItems",
              name: "gsi1",
              pk: { field: "gsi1pk", composite: ["role"] },
              sk: { field: "gsi1sk", composite: [] },
            },
          },
        }),
      )

      expect(UserEntity.indexes.byTenant.collection).toBe("TenantItems")
      expect(UserEntity.indexes.byTenant.type).toBe("isolated")
    })
  })

  // ---------------------------------------------------------------------------
  // Unique constraints
  // ---------------------------------------------------------------------------

  describe("unique constraints", () => {
    it("stores single-field unique constraints", () => {
      const UserEntity = withConfig(
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
          unique: { email: ["email"] },
        }),
      )

      expect(UserEntity.unique).toEqual({ email: ["email"] })
    })

    it("stores compound unique constraints", () => {
      class TenantUser extends Schema.Class<TenantUser>("TenantUser")({
        tenantId: Schema.String,
        userId: Schema.String,
        email: Schema.String,
      }) {}

      const TenantUserEntity = withConfig(
        Entity.make({
          model: TenantUser,
          entityType: "TenantUser",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
          unique: {
            email: ["email"],
            tenantEmail: ["tenantId", "email"],
          },
        }),
      )

      expect(TenantUserEntity.unique).toEqual({
        email: ["email"],
        tenantEmail: ["tenantId", "email"],
      })
    })
  })

  // ---------------------------------------------------------------------------
  // Operations — function existence
  // ---------------------------------------------------------------------------

  describe("operations", () => {
    it("has get, put, update, delete functions", () => {
      const UserEntity = withConfig(
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
        }),
      )

      expect(typeof UserEntity.get).toBe("function")
      expect(typeof UserEntity.put).toBe("function")
      expect(typeof UserEntity.update).toBe("function")
      expect(typeof UserEntity.delete).toBe("function")
    })

    it("has query namespace with named index accessors", () => {
      const UserEntity = withConfig(
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            byEmail: {
              name: "gsi1",
              pk: { field: "gsi1pk", composite: ["email"] },
              sk: { field: "gsi1sk", composite: [] },
            },
            byRole: {
              name: "gsi2",
              pk: { field: "gsi2pk", composite: ["role"] },
              sk: { field: "gsi2sk", composite: ["userId"] },
            },
          },
        }),
      )

      expect(typeof UserEntity.query.byEmail).toBe("function")
      expect(typeof UserEntity.query.byRole).toBe("function")
      // primary is NOT in query namespace
      expect((UserEntity.query as any).primary).toBeUndefined()
    })

    it("query accessor returns a Query object", () => {
      const UserEntity = withConfig(
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            byEmail: {
              name: "gsi1",
              pk: { field: "gsi1pk", composite: ["email"] },
              sk: { field: "gsi1sk", composite: [] },
            },
          },
        }),
      )

      const q = UserEntity.query.byEmail({ email: "test@example.com" })
      expect(Query.isQuery(q)).toBe(true)
    })
  })

  // ---------------------------------------------------------------------------
  // Entity without system fields
  // ---------------------------------------------------------------------------

  describe("entity without system fields", () => {
    it("Record schema equals Model schema when no system fields", () => {
      const SimpleEntity = withConfig(
        Entity.make({
          model: SimpleItem,
          entityType: "SimpleItem",
          primaryKey: {
            pk: { field: "pk", composite: ["itemId"] },
            sk: { field: "sk", composite: [] },
          },
        }),
      )

      const decodeModel = Schema.decodeUnknownSync(SimpleEntity.schemas.modelSchema)
      const decodeRecord = Schema.decodeUnknownSync(SimpleEntity.schemas.recordSchema)

      const input = { itemId: "i-1", name: "Test" }
      expect(decodeModel(input)).toEqual(decodeRecord(input))
    })
  })

  // ---------------------------------------------------------------------------
  // Type extractor smoke tests (compile-time + runtime)
  // ---------------------------------------------------------------------------

  describe("type extractors", () => {
    const UserEntity = withConfig(
      Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        indexes: {
          byEmail: {
            name: "gsi1",
            pk: { field: "gsi1pk", composite: ["email"] },
            sk: { field: "gsi1sk", composite: [] },
          },
        },
        timestamps: true,
        versioned: true,
      }),
    )

    it("all 7 type extractors are defined", () => {
      // These are type-level only, but we can verify the schemas exist at runtime
      expect(UserEntity.schemas.modelSchema).toBeDefined()
      expect(UserEntity.schemas.recordSchema).toBeDefined()
      expect(UserEntity.schemas.inputSchema).toBeDefined()
      expect(UserEntity.schemas.updateSchema).toBeDefined()
      expect(UserEntity.schemas.keySchema).toBeDefined()
      expect(UserEntity.schemas.itemSchema).toBeDefined()
      // Marshalled is a type alias — no runtime schema needed for Group 4
    })

    it("type-level: Model type compiles correctly", () => {
      // This is a compile-time check — if it compiles, the type extractor works
      type UserModel = Entity.Model<typeof UserEntity>
      const _check: UserModel = {
        userId: "u-1",
        email: "alice@example.com",
        displayName: "Alice" as any, // NonEmptyString
        role: "admin",
      }
      expect(_check.userId).toBe("u-1")
    })

    it("type-level: Key type compiles correctly", () => {
      type UserKey = Entity.Key<typeof UserEntity>
      const _check: UserKey = { userId: "u-1" }
      expect(_check.userId).toBe("u-1")
    })

    it("type-level: Marshalled type compiles correctly", () => {
      type UserMarshalled = Entity.Marshalled<typeof UserEntity>
      const _check: UserMarshalled = {
        pk: { S: "$myapp#v1#user#u-1" },
        userId: { S: "u-1" },
      }
      expect(_check.pk).toEqual({ S: "$myapp#v1#user#u-1" })
    })

    it("type-level: operation types are concrete (not any)", () => {
      // Verify get key type is { userId: string }
      type GetKey = Parameters<typeof UserEntity.get>[0]
      const _getKey: GetKey = { userId: "u-1" }

      // Verify query.byEmail pk type has { email: string }
      type QueryPk = Parameters<typeof UserEntity.query.byEmail>[0]
      const _queryPk: QueryPk = { email: "test@test.com" }

      // Verify update key type is { userId: string } (update now takes just key)
      type UpdateKey = Parameters<typeof UserEntity.update>[0]
      const _updateData: UpdateKey = { userId: "u-1" }

      // Verify Entity.Record includes system fields
      type UserRecord = Entity.Record<typeof UserEntity>
      type HasCreatedAt = UserRecord extends { readonly createdAt: unknown } ? true : false
      type HasVersion = UserRecord extends { readonly version: number } ? true : false
      const _hasCreatedAt: HasCreatedAt = true
      const _hasVersion: HasVersion = true

      expect(_getKey.userId).toBe("u-1")
      expect(_queryPk.email).toBe("test@test.com")
      expect(_updateData.userId).toBe("u-1")
      expect(_hasCreatedAt).toBe(true)
      expect(_hasVersion).toBe(true)
    })
  })

  // ---------------------------------------------------------------------------
  // Schema accessors (itemSchema, decodeMarshalledItem)
  // ---------------------------------------------------------------------------

  describe("schema accessors", () => {
    const UserEntity = withConfig(
      Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
        versioned: true,
      }),
    )

    it("itemSchema returns the entity's item schema", () => {
      const schema = Entity.itemSchema(UserEntity)
      expect(schema).toBe(UserEntity.schemas.itemSchema)
    })

    it.effect("itemSchema decodes an unmarshalled DynamoDB item", () =>
      Effect.gen(function* () {
        const schema = Entity.itemSchema(UserEntity)
        const rawItem = {
          pk: "$myapp#v1#user#u-1",
          sk: "$myapp#v1#user",
          __edd_e__: "User",
          userId: "u-1",
          email: "alice@test.com",
          displayName: "Alice",
          role: "admin",
          version: 1,
          createdAt: "2024-01-15T10:00:00Z",
          updatedAt: "2024-01-15T10:00:00Z",
        }
        const decoded = yield* Schema.decodeUnknownEffect(schema)(rawItem)
        expect(decoded).toMatchObject({
          userId: "u-1",
          email: "alice@test.com",
          displayName: "Alice",
          role: "admin",
          version: 1,
        })
      }),
    )

    it.effect("decodeMarshalledItem decodes a marshalled DynamoDB item", () =>
      Effect.gen(function* () {
        const marshalledItem = toAttributeMap({
          pk: "$myapp#v1#user#u-1",
          sk: "$myapp#v1#user",
          __edd_e__: "User",
          userId: "u-1",
          email: "alice@test.com",
          displayName: "Alice",
          role: "admin",
          version: 1,
          createdAt: "2024-01-15T10:00:00Z",
          updatedAt: "2024-01-15T10:00:00Z",
        })
        const decoded = yield* Entity.decodeMarshalledItem(UserEntity, marshalledItem)
        expect(decoded).toMatchObject({
          userId: "u-1",
          email: "alice@test.com",
          role: "admin",
        })
      }),
    )

    it.effect("decodeMarshalledItem fails with ValidationError on invalid data", () =>
      Effect.gen(function* () {
        const marshalledItem = toAttributeMap({ invalid: "data" })
        const error = yield* Entity.decodeMarshalledItem(UserEntity, marshalledItem).pipe(
          Effect.flip,
        )
        expect(error._tag).toBe("ValidationError")
        expect(error.entityType).toBe("User")
        expect(error.operation).toBe("decodeMarshalledItem")
      }),
    )

    // Regression: #16 — sparse GSIs stripped from NewImage must not crash decode.
    // A common stream-handler pattern: decode a DynamoDB Stream NewImage for an
    // item whose GSI composites haven't been filled yet (e.g. enrichment-owned
    // attributes). Before the fix, itemSchema required every GSI pk/sk as
    // `Schema.String`, so decodeMarshalledItem rejected the NewImage with
    // `MissingKey` on the sparse GSI attribute.
    describe("sparse GSI (issue #16)", () => {
      class Device extends Schema.Class<Device>("Device")({
        channel: Schema.String,
        deviceId: Schema.String,
        timestamp: Schema.Number,
        accountId: Schema.optional(Schema.String),
      }) {}

      const DeviceEntity = withConfig(
        Entity.make({
          model: Device,
          entityType: "device",
          primaryKey: {
            pk: { field: "pk", composite: ["channel", "deviceId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            byAccount: {
              name: "gsi1",
              pk: { field: "gsi1pk", composite: ["accountId"] },
              sk: { field: "gsi1sk", composite: ["channel", "deviceId"] },
            },
          },
        }),
      )

      it.effect("decodeMarshalledItem succeeds when GSI keys are absent", () =>
        Effect.gen(function* () {
          // NewImage for a device ingested before enrichment stamped accountId:
          // no gsi1pk / gsi1sk — sparse GSI, legitimate item state.
          const streamNewImage = toAttributeMap({
            pk: "$myapp#v1#device#c_channel-a#deviceid_d-1",
            sk: "$myapp#v1#device",
            __edd_e__: "device",
            channel: "channel-a",
            deviceId: "d-1",
            timestamp: 1700000000,
          })
          const decoded = yield* Entity.decodeMarshalledItem(DeviceEntity, streamNewImage)
          expect(decoded).toMatchObject({
            channel: "channel-a",
            deviceId: "d-1",
            timestamp: 1700000000,
            __edd_e__: "device",
          })
          // Absent GSI keys stay absent — not coerced to undefined-valued props.
          expect("gsi1pk" in (decoded as object)).toBe(false)
          expect("gsi1sk" in (decoded as object)).toBe(false)
        }),
      )

      it.effect("decodeMarshalledItem still decodes GSI keys when present", () =>
        Effect.gen(function* () {
          const streamNewImage = toAttributeMap({
            pk: "$myapp#v1#device#c_channel-a#deviceid_d-1",
            sk: "$myapp#v1#device",
            gsi1pk: "$myapp#v1#device#acct_a-1",
            gsi1sk: "$myapp#v1#device#c_channel-a#deviceid_d-1",
            __edd_e__: "device",
            channel: "channel-a",
            deviceId: "d-1",
            timestamp: 1700000000,
            accountId: "a-1",
          })
          const decoded = yield* Entity.decodeMarshalledItem(DeviceEntity, streamNewImage)
          expect(decoded).toMatchObject({
            gsi1pk: "$myapp#v1#device#acct_a-1",
            gsi1sk: "$myapp#v1#device#c_channel-a#deviceid_d-1",
            accountId: "a-1",
          })
        }),
      )

      it.effect("decodeMarshalledItem still rejects missing primary pk", () =>
        Effect.gen(function* () {
          // Primary pk stays required even after the sparse-GSI relaxation.
          const streamNewImage = toAttributeMap({
            sk: "$myapp#v1#device",
            __edd_e__: "device",
            channel: "channel-a",
            deviceId: "d-1",
            timestamp: 1700000000,
          })
          const error = yield* Entity.decodeMarshalledItem(DeviceEntity, streamNewImage).pipe(
            Effect.flip,
          )
          expect(error._tag).toBe("ValidationError")
          expect(error.operation).toBe("decodeMarshalledItem")
        }),
      )
    })
  })

  // ---------------------------------------------------------------------------
  // Schema.Struct model support
  // ---------------------------------------------------------------------------

  describe("Schema.Struct model support", () => {
    it("works with Schema.Struct as model", () => {
      const ItemStruct = Schema.Struct({
        itemId: Schema.String,
        value: Schema.Number,
      })

      const StructEntity = withConfig(
        Entity.make({
          model: ItemStruct,
          entityType: "Item",
          primaryKey: {
            pk: { field: "pk", composite: ["itemId"] },
            sk: { field: "sk", composite: [] },
          },
        }),
      )

      expect(StructEntity.entityType).toBe("Item")
      const decode = Schema.decodeUnknownSync(StructEntity.schemas.modelSchema)
      const result = decode({ itemId: "i-1", value: 42 })
      expect(result.itemId).toBe("i-1")
      expect(result.value).toBe(42)
    })
  })

  // ---------------------------------------------------------------------------
  // Schema.Class instanceof — model-mode decode returns proper instances
  // ---------------------------------------------------------------------------

  describe("Schema.Class instanceof", () => {
    const ClassEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    it.effect("get returns Schema.Class instance", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            itemId: "i-1",
            name: "Test",
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            __edd_e__: "SimpleItem",
          }),
        })

        const result = yield* ClassEntity.get({ itemId: "i-1" }).asEffect()
        expect(result).toBeInstanceOf(SimpleItem)
        expect(result.itemId).toBe("i-1")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("put returns Schema.Class instance", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValueOnce({})

        const result = yield* ClassEntity.put({ itemId: "i-1", name: "Test" }).asEffect()
        expect(result).toBeInstanceOf(SimpleItem)
        expect(result.itemId).toBe("i-1")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("create returns Schema.Class instance", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValueOnce({})

        const result = yield* ClassEntity.create({ itemId: "i-1", name: "Test" }).asEffect()
        expect(result).toBeInstanceOf(SimpleItem)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update returns Schema.Class instance", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            itemId: "i-1",
            name: "Updated",
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            __edd_e__: "SimpleItem",
          }),
        })

        const result = yield* ClassEntity.update({ itemId: "i-1" }).pipe(
          Entity.set({ name: "Updated" }),
          Entity.asModel,
        )
        expect(result).toBeInstanceOf(SimpleItem)
        expect(result.name).toBe("Updated")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("query returns Schema.Class instances", () =>
      Effect.gen(function* () {
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              userId: "u-1",
              email: "a@test.com",
              displayName: "Alice",
              role: "admin",
              pk: "$myapp#v1#user#u-1",
              sk: "$myapp#v1#user",
              gsi1pk: "$myapp#v1#user#a@test.com",
              gsi1sk: "$myapp#v1#user",
              __edd_e__: "User",
            }),
          ],
        })

        const QueryEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "User",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            indexes: {
              byEmail: {
                name: "gsi1",
                pk: { field: "gsi1pk", composite: ["email"] },
                sk: { field: "gsi1sk", composite: [] },
              },
            },
          }),
        )

        const page = yield* QueryEntity.query.byEmail({ email: "a@test.com" }).pipe(Query.execute)
        expect(page.items).toHaveLength(1)
        expect(page.items[0]).toBeInstanceOf(User)
        expect(page.items[0]!.userId).toBe("u-1")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("Schema.Struct model returns plain object (not a class instance)", () =>
      Effect.gen(function* () {
        const StructModel = Schema.Struct({
          itemId: Schema.String,
          value: Schema.Number,
        })

        const StructEntity = withConfig(
          Entity.make({
            model: StructModel,
            entityType: "StructItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
          }),
        )

        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            itemId: "i-1",
            value: 42,
            pk: "$myapp#v1#structitem#i-1",
            sk: "$myapp#v1#structitem",
            __edd_e__: "StructItem",
          }),
        })

        const result = yield* StructEntity.get({ itemId: "i-1" }).asEffect()
        expect(result.itemId).toBe("i-1")
        expect(result.value).toBe(42)
        // Plain object, not an instance of any class
        expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // Full configuration test (mimics design-v2.md example)
  // ---------------------------------------------------------------------------

  describe("full configuration", () => {
    it("creates entity matching design-v2.md User example", () => {
      const UserEntity = withConfig(
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            byEmail: {
              name: "gsi2",
              pk: { field: "gsi2pk", composite: ["email"] },
              sk: { field: "gsi2sk", composite: [] },
            },
          },
          timestamps: true,
          versioned: { retain: true },
          softDelete: true,
          unique: { email: ["email"] },
        }),
      )

      // Entity properties
      expect(UserEntity._tag).toBe("Entity")
      expect(UserEntity.entityType).toBe("User")
      expect(UserEntity.timestamps).toBe(true)
      expect(UserEntity.versioned).toEqual({ retain: true })
      expect(UserEntity.softDelete).toBe(true)
      expect(UserEntity.unique).toEqual({ email: ["email"] })

      // System fields resolved
      expect(UserEntity.systemFields.createdAt).toBe("createdAt")
      expect(UserEntity.systemFields.updatedAt).toBe("updatedAt")
      expect(UserEntity.systemFields.version).toBe("version")

      // All 6 schemas built (Marshalled is type-only)
      expect(UserEntity.schemas.modelSchema).toBeDefined()
      expect(UserEntity.schemas.recordSchema).toBeDefined()
      expect(UserEntity.schemas.inputSchema).toBeDefined()
      expect(UserEntity.schemas.updateSchema).toBeDefined()
      expect(UserEntity.schemas.keySchema).toBeDefined()
      expect(UserEntity.schemas.itemSchema).toBeDefined()

      // Query namespace has byEmail but not primary
      expect(typeof UserEntity.query.byEmail).toBe("function")
    })
  })

  // ---------------------------------------------------------------------------
  // put operation
  // ---------------------------------------------------------------------------

  describe("put", () => {
    const SimpleEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    it.effect("puts an item and returns the record", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValueOnce({})

        const result = yield* SimpleEntity.put({ itemId: "i-1", name: "Test" }).asEffect()

        expect(result.itemId).toBe("i-1")
        expect(result.name).toBe("Test")
        expect(mockPutItem).toHaveBeenCalledOnce()

        const call = mockPutItem.mock.calls[0]![0]
        expect(call.TableName).toBe("test-table")
        expect(call.Item.pk.S).toBe("$myapp#v1#simpleitem#itemid_i-1")
        expect(call.Item.__edd_e__.S).toBe("SimpleItem")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("adds timestamps when configured", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValueOnce({})

        const TimestampEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "TSItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            timestamps: true,
          }),
        )

        const result = yield* TimestampEntity.put({ itemId: "i-1", name: "Test" }).pipe(
          Entity.asRecord,
        )
        expect(result.createdAt).toBeDefined()
        expect(result.updatedAt).toBeDefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("adds version = 1 when versioned", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValueOnce({})

        const VersionedEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "VerItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: true,
          }),
        )

        const result = yield* VersionedEntity.put({ itemId: "i-1", name: "Test" }).pipe(
          Entity.asRecord,
        )
        expect(result.version).toBe(1)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("fails with ValidationError on invalid input", () =>
      Effect.gen(function* () {
        const error = yield* SimpleEntity.put({ itemId: 123 } as any)
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ValidationError")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("propagates DynamoError from client", () =>
      Effect.gen(function* () {
        mockPutItem.mockRejectedValueOnce(new Error("connection refused"))

        const error = yield* SimpleEntity.put({ itemId: "i-1", name: "Test" })
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("DynamoError")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("uses transactWriteItems for unique constraints", () =>
      Effect.gen(function* () {
        mockTransactWriteItems.mockResolvedValueOnce({})

        const UniqueEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "UniqueUser",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            unique: { email: ["email"] },
          }),
        )

        yield* UniqueEntity.put({
          userId: "u-1",
          email: "alice@test.com",
          displayName: "Alice",
          role: "admin",
        }).asEffect()

        expect(mockTransactWriteItems).toHaveBeenCalledOnce()
        expect(mockPutItem).not.toHaveBeenCalled()

        // Transaction should have 2 items: entity + sentinel
        const call = mockTransactWriteItems.mock.calls[0]![0]
        expect(call.TransactItems).toHaveLength(2)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("detects UniqueConstraintViolation from transaction", () =>
      Effect.gen(function* () {
        const txError = new Error("TransactionCanceledException")
        ;(txError as any).name = "TransactionCanceledException"
        ;(txError as any).CancellationReasons = [
          { Code: "None" }, // entity item
          { Code: "ConditionalCheckFailed" }, // sentinel
        ]
        mockTransactWriteItems.mockRejectedValueOnce(txError)

        const UniqueEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "UniqueUser",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            unique: { email: ["email"] },
          }),
        )

        const error = yield* UniqueEntity.put({
          userId: "u-1",
          email: "alice@test.com",
          displayName: "Alice",
          role: "admin",
        })
          .asEffect()
          .pipe(Effect.flip)

        expect(error._tag).toBe("UniqueConstraintViolation")
        if (error._tag === "UniqueConstraintViolation") {
          expect(error.constraint).toBe("email")
          expect(error.fields).toEqual({ email: "alice@test.com" })
        }
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("returns TransactionOverflow when DynamoDB rejects over 100 items (#144)", () =>
      Effect.gen(function* () {
        const rejection = awsValidationException(DDB_TOO_MANY_ITEMS)
        mockTransactWriteItems.mockRejectedValueOnce(rejection)
        // Build an entity with 100 unique constraints → 101 transact items (1 main + 100 sentinels)
        const uniqueConstraints: Record<string, ReadonlyArray<"email">> = {}
        for (let i = 0; i < 100; i++) {
          uniqueConstraints[`c${i}`] = ["email"]
        }

        const OverflowEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "OverflowUser",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            unique: uniqueConstraints,
          }),
        )

        const error = yield* OverflowEntity.put({
          userId: "u-1",
          email: "alice@test.com",
          displayName: "Alice",
          role: "admin",
        })
          .asEffect()
          .pipe(
            Effect.matchEffect({
              onSuccess: () => Effect.fail("expected failure" as const),
              onFailure: (e) => Effect.succeed(e),
            }),
          )

        // Type-safe check via runtime assertion
        const overflow = error as unknown as TransactionOverflow
        expect(overflow._tag).toBe("TransactionOverflow")
        expect(overflow.entityType).toBe("OverflowUser")
        expect(overflow.operation).toBe("put")
        expect(overflow.itemCount).toBe(101)
        expect(overflow.limit).toBe(100)
        // Sent once — not pre-checked, and never retried as a lost race —
        // with DynamoDB's error kept as the cause.
        expect(mockTransactWriteItems).toHaveBeenCalledOnce()
        expect((overflow.cause as DynamoError).cause).toBe(rejection)
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // Sparse unique constraints — issue #25
  //
  // When a unique constraint references an optional model field, omitting the
  // field on a write must NOT compose a sentinel keyed on the literal string
  // "undefined". Sentinels are sparse — emitted only when every composing field
  // is present. This mirrors GSI sparse semantics (`tryComposeIndexKeys`).
  // ---------------------------------------------------------------------------

  describe("sparse unique constraints", () => {
    class OptionalUser extends Schema.Class<OptionalUser>("OptionalUser")({
      userId: Schema.String,
      email: Schema.String,
      deviceBinding: Schema.optional(Schema.String),
      transponderId: Schema.optional(Schema.String),
    }) {}

    const SparseEntity = withConfig(
      Entity.make({
        model: OptionalUser,
        entityType: "SparseUser",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        unique: {
          email: ["email"],
          deviceBinding: ["deviceBinding"],
          transponderId: ["transponderId"],
        },
        versioned: true,
      }),
    )

    // -------------------------------------------------------------------------
    // put — sparse skip
    // -------------------------------------------------------------------------

    it.effect("put: omits sentinel for unique constraint with undefined field", () =>
      Effect.gen(function* () {
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* SparseEntity.put({
          userId: "u-1",
          email: "alice@test.com",
          // deviceBinding + transponderId omitted
        }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // entity item + email sentinel only — no deviceBinding/transponderId sentinels
        expect(call.TransactItems).toHaveLength(2)

        const sentinelTags = call.TransactItems.slice(1).map(
          (t: any) => t.Put.Item.__edd_e__.S as string,
        )
        expect(sentinelTags).toEqual(["SparseUser._unique.email"])

        // Critically: no sentinel keyed on the literal string "undefined"
        for (const item of call.TransactItems as Array<any>) {
          expect(item.Put.Item.pk.S).not.toContain("undefined")
        }
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("put: two records omitting the same optional unique field don't collide", () =>
      Effect.gen(function* () {
        mockTransactWriteItems.mockResolvedValueOnce({})
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* SparseEntity.put({ userId: "u-1", email: "alice@test.com" }).asEffect()
        yield* SparseEntity.put({ userId: "u-2", email: "bob@test.com" }).asEffect()

        // Neither call writes a deviceBinding sentinel — second put would fail with
        // false UniqueConstraintViolation under the v1.3.1 buggy behavior.
        const allItems = [
          ...(mockTransactWriteItems.mock.calls[0]![0].TransactItems as Array<any>),
          ...(mockTransactWriteItems.mock.calls[1]![0].TransactItems as Array<any>),
        ]
        const sentinelTags = allItems
          .map((t) => t.Put?.Item?.__edd_e__?.S as string | undefined)
          .filter((s): s is string => s?.includes("_unique") ?? false)
        expect(sentinelTags).toEqual(["SparseUser._unique.email", "SparseUser._unique.email"])
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("put: emits sentinel only for the optional field that is defined", () =>
      Effect.gen(function* () {
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* SparseEntity.put({
          userId: "u-1",
          email: "alice@test.com",
          deviceBinding: "device-abc",
          // transponderId omitted
        }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        expect(call.TransactItems).toHaveLength(3) // entity + email + deviceBinding
        const sentinelTags = call.TransactItems.slice(1).map(
          (t: any) => t.Put.Item.__edd_e__.S as string,
        )
        expect(sentinelTags.sort()).toEqual([
          "SparseUser._unique.deviceBinding",
          "SparseUser._unique.email",
        ])
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("put: maps cancellation reasons to the correct sparse-skipped constraint", () =>
      Effect.gen(function* () {
        // Two sentinels emitted (email + deviceBinding); transponderId is sparse-skipped.
        // Simulate the deviceBinding sentinel (index 2) failing — error must report
        // "deviceBinding", not be confused by the constraint that wasn't emitted.
        const txError = new Error("TransactionCanceledException")
        ;(txError as any).name = "TransactionCanceledException"
        ;(txError as any).CancellationReasons = [
          { Code: "None" }, // entity put
          { Code: "None" }, // email sentinel
          { Code: "ConditionalCheckFailed" }, // deviceBinding sentinel
        ]
        mockTransactWriteItems.mockRejectedValueOnce(txError)

        const error = yield* SparseEntity.put({
          userId: "u-1",
          email: "alice@test.com",
          deviceBinding: "taken-device",
        })
          .asEffect()
          .pipe(Effect.flip)

        expect(error._tag).toBe("UniqueConstraintViolation")
        if (error._tag === "UniqueConstraintViolation") {
          expect(error.constraint).toBe("deviceBinding")
          expect(error.fields).toEqual({ deviceBinding: "taken-device" })
        }
      }).pipe(Effect.provide(TestLayer)),
    )

    // -------------------------------------------------------------------------
    // update — 4-state transition coverage
    // -------------------------------------------------------------------------

    /** Mock the read-then-transact path for a current record with the given fields. */
    const mockCurrentItem = (current: globalThis.Record<string, unknown>) => {
      mockGetItem.mockResolvedValueOnce({
        Item: toAttributeMap({
          pk: `$myapp#v1#sparseuser#${current.userId}`,
          sk: "$myapp#v1#sparseuser",
          __edd_e__: "SparseUser",
          version: 1,
          ...current,
        }),
      })
      mockTransactWriteItems.mockResolvedValueOnce({})
    }

    /**
     * Pull (Delete-key, Put-tag) tuples from the most recent transactWriteItems call.
     * Constraint names are extracted from the lowercased PK path (Delete) or from the
     * cased `__edd_e__` tag (Put), then lowercased for stable comparison.
     */
    const sentinelOpsFromLastCall = (): Array<{
      kind: "Delete" | "Put"
      constraint: string | undefined
      pk: string
    }> => {
      const calls = mockTransactWriteItems.mock.calls
      const call = calls[calls.length - 1]![0]
      const ops: Array<{ kind: "Delete" | "Put"; constraint: string | undefined; pk: string }> = []
      for (const item of call.TransactItems as Array<any>) {
        if (item.Delete) {
          const pk = item.Delete.Key.pk.S as string
          const m = pk.match(/sparseuser\.(\w+)/)
          ops.push({ kind: "Delete", constraint: m?.[1], pk })
        } else if (item.Put) {
          const tag = item.Put.Item?.__edd_e__?.S as string | undefined
          const m = tag?.match(/_unique\.(\w+)/)
          if (m) ops.push({ kind: "Put", constraint: m[1]!.toLowerCase(), pk: item.Put.Item.pk.S })
        }
      }
      return ops
    }

    it.effect("update: undefined → defined emits Put only (no Delete)", () =>
      Effect.gen(function* () {
        mockCurrentItem({ userId: "u-1", email: "alice@test.com" })

        yield* SparseEntity.update({ userId: "u-1" }).pipe(
          Entity.set({ deviceBinding: "device-abc" }),
          Entity.asModel,
        )

        const ops = sentinelOpsFromLastCall()
        // PK casing is lowercase per schema config — constraint names are lowercased
        expect(ops).toEqual([{ kind: "Put", constraint: "devicebinding", pk: expect.any(String) }])
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update: defined → undefined emits Delete only (no Put)", () =>
      Effect.gen(function* () {
        mockCurrentItem({
          userId: "u-1",
          email: "alice@test.com",
          deviceBinding: "device-abc",
        })

        yield* SparseEntity.update({ userId: "u-1" }).pipe(
          Entity.remove(["deviceBinding"]),
          Entity.asModel,
        )

        const ops = sentinelOpsFromLastCall()
        expect(ops).toEqual([
          { kind: "Delete", constraint: "devicebinding", pk: expect.any(String) },
        ])
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update: defined → defined (changed) emits Delete + Put", () =>
      Effect.gen(function* () {
        mockCurrentItem({
          userId: "u-1",
          email: "alice@test.com",
          deviceBinding: "device-old",
        })

        yield* SparseEntity.update({ userId: "u-1" }).pipe(
          Entity.set({ deviceBinding: "device-new" }),
          Entity.asModel,
        )

        const ops = sentinelOpsFromLastCall()
        expect(ops).toEqual([
          {
            kind: "Delete",
            constraint: "devicebinding",
            pk: expect.stringContaining("device-old"),
          },
          { kind: "Put", constraint: "devicebinding", pk: expect.stringContaining("device-new") },
        ])
      }).pipe(Effect.provide(TestLayer)),
    )

    // -------------------------------------------------------------------------
    // delete — sparse skip on cleanup
    // -------------------------------------------------------------------------

    it.effect("delete: skips sentinel cleanup for fields that were unset", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            userId: "u-1",
            email: "alice@test.com",
            // deviceBinding + transponderId never set
            pk: "$myapp#v1#sparseuser#u-1",
            sk: "$myapp#v1#sparseuser",
            __edd_e__: "SparseUser",
            version: 1,
          }),
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* SparseEntity.delete({ userId: "u-1" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // Delete entity + Delete email sentinel only — no deviceBinding/transponderId deletes
        expect(call.TransactItems).toHaveLength(2)
        for (const item of call.TransactItems as Array<any>) {
          expect(item.Delete.Key.pk.S).not.toContain("undefined")
        }
      }).pipe(Effect.provide(TestLayer)),
    )

    // -------------------------------------------------------------------------
    // restore — sparse skip on re-establish
    // -------------------------------------------------------------------------

    it.effect("restore: skips sentinel re-establish for fields that were unset", () =>
      Effect.gen(function* () {
        const SoftDeletedSparse = withConfig(
          Entity.make({
            model: OptionalUser,
            entityType: "SparseUser",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            unique: {
              email: ["email"],
              deviceBinding: ["deviceBinding"],
            },
            softDelete: true,
            versioned: true,
          }),
        )

        // Soft-deleted item: SK rewritten to deleted form
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              userId: "u-1",
              email: "alice@test.com",
              // deviceBinding never set
              pk: "$myapp#v1#sparseuser#u-1",
              sk: "$myapp#v1#sparseuser#deleted#1700000000000",
              __edd_e__: "SparseUser",
              version: 1,
              deletedAt: "2026-04-22T00:00:00.000Z",
            }),
          ],
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* SoftDeletedSparse.restore({ userId: "u-1" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        const sentinelPuts = (call.TransactItems as Array<any>).filter(
          (t) =>
            t.Put?.Item?.__edd_e__?.S != null &&
            (t.Put.Item.__edd_e__.S as string).includes("_unique"),
        )
        expect(sentinelPuts).toHaveLength(1)
        expect(sentinelPuts[0].Put.Item.__edd_e__.S).toBe("SparseUser._unique.email")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // get operation
  // ---------------------------------------------------------------------------

  describe("get", () => {
    const SimpleEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    it.effect("gets an item and returns the record", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            itemId: "i-1",
            name: "Test",
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            __edd_e__: "SimpleItem",
          }),
        })

        const result = yield* SimpleEntity.get({ itemId: "i-1" }).asEffect()
        expect(result.itemId).toBe("i-1")
        expect(result.name).toBe("Test")

        const call = mockGetItem.mock.calls[0]![0]
        expect(call.TableName).toBe("test-table")
        expect(call.Key.pk.S).toBe("$myapp#v1#simpleitem#itemid_i-1")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("returns ItemNotFound when item does not exist", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({ Item: undefined })

        const error = yield* SimpleEntity.get({ itemId: "missing" }).asEffect().pipe(Effect.flip)
        expect(error._tag).toBe("ItemNotFound")
        if (error._tag === "ItemNotFound") {
          expect(error.entityType).toBe("SimpleItem")
        }
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("propagates DynamoError from client", () =>
      Effect.gen(function* () {
        mockGetItem.mockRejectedValueOnce(new Error("connection refused"))

        const error = yield* SimpleEntity.get({ itemId: "i-1" }).asEffect().pipe(Effect.flip)
        expect(error._tag).toBe("DynamoError")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("decodes record with timestamps", () =>
      Effect.gen(function* () {
        const TSEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "TSItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            timestamps: true,
            versioned: true,
          }),
        )

        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            itemId: "i-1",
            name: "Test",
            createdAt: "2024-01-15T00:00:00Z",
            updatedAt: "2024-01-15T00:00:00Z",
            version: 3,
            pk: "$myapp#v1#tsitem#i-1",
            sk: "$myapp#v1#tsitem",
            __edd_e__: "TSItem",
          }),
        })

        const result = yield* TSEntity.get({ itemId: "i-1" }).pipe(Entity.asRecord)
        expect(result.itemId).toBe("i-1")
        expect(result.version).toBe(3)
        expect(result.createdAt).toBeDefined()
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // consistentRead combinator (EntityGet)
  // ---------------------------------------------------------------------------

  describe("consistentRead", () => {
    const SimpleEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    it.effect("passes ConsistentRead to getItem (data-last)", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            itemId: "i-1",
            name: "Test",
            __edd_e__: "SimpleItem",
          }),
        })

        yield* SimpleEntity.get({ itemId: "i-1" }).pipe(Entity.consistentRead(), Entity.asModel)
        expect(mockGetItem).toHaveBeenCalledOnce()
        const input = mockGetItem.mock.calls[0]![0]
        expect(input.ConsistentRead).toBe(true)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("passes ConsistentRead to getItem (data-first)", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            itemId: "i-1",
            name: "Test",
            __edd_e__: "SimpleItem",
          }),
        })

        yield* Entity.consistentRead(SimpleEntity.get({ itemId: "i-1" })).asEffect()
        expect(mockGetItem).toHaveBeenCalledOnce()
        const input = mockGetItem.mock.calls[0]![0]
        expect(input.ConsistentRead).toBe(true)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("does not pass ConsistentRead when not set", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            itemId: "i-1",
            name: "Test",
            __edd_e__: "SimpleItem",
          }),
        })

        yield* SimpleEntity.get({ itemId: "i-1" }).asEffect()
        expect(mockGetItem).toHaveBeenCalledOnce()
        const input = mockGetItem.mock.calls[0]![0]
        expect(input.ConsistentRead).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // project
  // ---------------------------------------------------------------------------

  describe("project", () => {
    const SimpleEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    it.effect("passes ProjectionExpression to getItem (data-last)", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            itemId: "i-1",
            name: "Test",
          }),
        })

        const result = yield* SimpleEntity.get({ itemId: "i-1" }).pipe(
          Entity.project(["itemId", "name"]),
          Entity.asModel,
        )

        expect(result).toEqual(expect.objectContaining({ itemId: "i-1", name: "Test" }))

        const input = mockGetItem.mock.calls[0]![0]
        expect(input.ProjectionExpression).toBe("#proj_itemId, #proj_name")
        expect(input.ExpressionAttributeNames).toEqual({
          "#proj_itemId": "itemId",
          "#proj_name": "name",
        })
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("passes ProjectionExpression to getItem (data-first)", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            itemId: "i-1",
          }),
        })

        const result = yield* Entity.project(SimpleEntity.get({ itemId: "i-1" }), [
          "itemId",
        ]).asEffect()

        expect(result).toEqual(expect.objectContaining({ itemId: "i-1" }))

        const input = mockGetItem.mock.calls[0]![0]
        expect(input.ProjectionExpression).toBe("#proj_itemId")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("returns raw record without schema decode", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            name: "Test",
            __edd_e__: "SimpleItem",
          }),
        })

        const result = yield* SimpleEntity.get({ itemId: "i-1" }).pipe(
          Entity.project(["name"]),
          Entity.asModel,
        )

        // Raw record — __edd_e__ is visible (not stripped by schema decode)
        expect(result.__edd_e__).toBe("SimpleItem")
        expect(result.name).toBe("Test")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // update operation
  // ---------------------------------------------------------------------------

  describe("write limits are diagnosed from DynamoDB's rejection (#144)", () => {
    const Items = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
        indexes: {
          byName: {
            name: "gsi1",
            pk: { field: "gsi1pk", composite: [] },
            sk: { field: "gsi1sk", composite: ["name"] },
          },
        },
      }),
    )

    it.effect("put: an oversized item is a ValidationError naming the entity and key", () =>
      Effect.gen(function* () {
        const rejection = awsValidationException(DDB_ITEM_SIZE)
        mockPutItem.mockRejectedValueOnce(rejection)
        const error = yield* Items.put({ itemId: "i-1", name: "x".repeat(410_000) })
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ValidationError")
        const failure = error as ValidationError
        expect(failure.entityType).toBe("SimpleItem")
        expect(failure.operation).toBe("put")
        const text = String(failure.cause)
        expect(text).toContain(
          "the item of the SimpleItem put, at pk=$myapp#v1#simpleitem#itemid_i-1",
        )
        expect(text).toContain("409600 bytes (400 KB)")
        expect(((failure.cause as Error).cause as DynamoError).cause).toBe(rejection)
        expect(mockPutItem).toHaveBeenCalledOnce()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("put: a sort key over 1024 bytes names its attribute", () =>
      Effect.gen(function* () {
        mockPutItem.mockRejectedValueOnce(awsValidationException(DDB_SORT_KEY_LOCAL))
        const error = yield* Items.put({ itemId: "i-1", name: "n".repeat(1100) })
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ValidationError")
        expect(String((error as ValidationError).cause)).toContain('the sort key "gsi1sk"')
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("put: a partition key over 2048 bytes names its attribute (#144)", () =>
      Effect.gen(function* () {
        const rejection = awsValidationException(DDB_TABLE_KEY_SIZE_LOCAL)
        mockPutItem.mockRejectedValueOnce(rejection)
        const error = yield* Items.put({ itemId: "i".repeat(2100), name: "n" })
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ValidationError")
        const text = String((error as ValidationError).cause)
        expect(text).toContain('the partition key "pk" of the SimpleItem put')
        expect(text).toContain("longer than DynamoDB's 2048-byte limit for a partition key")
        expect(((error as ValidationError).cause as Error).cause).toBeInstanceOf(DynamoError)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update: a partition key over 2048 bytes, in AWS's wording, is named (#144)", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockRejectedValueOnce(awsValidationException(DDB_PARTITION_KEY_AWS))
        const error = yield* Items.update({ itemId: "i".repeat(2100) })
          .pipe(Entity.set({ name: "m" }))
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ValidationError")
        expect(String((error as ValidationError).cause)).toContain(
          'the partition key "pk" of the SimpleItem update',
        )
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("put: a sort-key message with no key over 1024 bytes passes through", () =>
      Effect.gen(function* () {
        const rejection = awsValidationException(DDB_SORT_KEY_LOCAL)
        mockPutItem.mockRejectedValueOnce(rejection)
        const error = yield* Items.put({ itemId: "i-1", name: "short" })
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("DynamoError")
        expect((error as DynamoError).cause).toBe(rejection)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update: an item grown past 400 KB is a ValidationError", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockRejectedValueOnce(awsValidationException(DDB_ITEM_SIZE_UPDATE))
        const error = yield* Items.update({ itemId: "i-1" })
          .pipe(Entity.set({ name: "y".repeat(1000) }))
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ValidationError")
        const failure = error as ValidationError
        expect(failure.operation).toBe("update")
        expect(String(failure.cause)).toContain(
          "the SimpleItem update, at pk=$myapp#v1#simpleitem#itemid_i-1",
        )
        expect(String(failure.cause)).toContain("not in the request")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("delete: an unrecognised ValidationException passes through unchanged", () =>
      Effect.gen(function* () {
        const rejection = awsValidationException(
          "The provided key element does not match the schema",
        )
        mockDeleteItem.mockRejectedValueOnce(rejection)
        const error = yield* Items.delete({ itemId: "i-1" }).asEffect().pipe(Effect.flip)
        expect(error._tag).toBe("DynamoError")
        expect((error as DynamoError).cause).toBe(rejection)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("create: an oversized item is a ValidationError, never ConditionalCheckFailed", () =>
      Effect.gen(function* () {
        const rejection = awsValidationException(DDB_ITEM_SIZE)
        mockPutItem.mockRejectedValueOnce(rejection)
        const error = yield* Items.create({ itemId: "i-1", name: "x".repeat(410_000) })
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ValidationError")
        const text = String((error as ValidationError).cause)
        expect(text).toContain("at pk=$myapp#v1#simpleitem#itemid_i-1")
        expect(text).toContain("Nothing was written.")
        expect(((error as ValidationError).cause as Error).cause).toBeInstanceOf(DynamoError)
        expect(mockPutItem).toHaveBeenCalledOnce()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("upsert: an item grown past 400 KB is a ValidationError", () =>
      Effect.gen(function* () {
        const rejection = awsValidationException(DDB_ITEM_SIZE_UPDATE)
        mockUpdateItem.mockRejectedValueOnce(rejection)
        const error = yield* Items.upsert({ itemId: "i-1", name: "y".repeat(1000) })
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ValidationError")
        const failure = error as ValidationError
        expect(failure.operation).toBe("upsert")
        expect(String(failure.cause)).toContain(
          "the item of the SimpleItem upsert, at pk=$myapp#v1#simpleitem#itemid_i-1",
        )
        expect(((failure.cause as Error).cause as DynamoError).cause).toBe(rejection)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("upsert: an unrecognised ValidationException passes through unchanged", () =>
      Effect.gen(function* () {
        const rejection = awsValidationException("Some other validation problem")
        mockUpdateItem.mockRejectedValueOnce(rejection)
        const error = yield* Items.upsert({ itemId: "i-1", name: "n" }).asEffect().pipe(Effect.flip)
        expect(error._tag).toBe("DynamoError")
        expect((error as DynamoError).cause).toBe(rejection)
      }).pipe(Effect.provide(TestLayer)),
    )

    const UniqueItems = withConfig(
      Entity.make({
        model: User,
        entityType: "DiagUnique",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        unique: { email: ["email"] },
      }),
    )

    it.effect("transaction put: the oversized main item of a unique put is named", () =>
      Effect.gen(function* () {
        const rejection = awsValidationException(DDB_ITEM_SIZE)
        mockTransactWriteItems.mockRejectedValueOnce(rejection)
        const error = yield* UniqueItems.put({
          userId: "u-1",
          email: "a@x.io",
          displayName: "x".repeat(410_000),
          role: "admin",
        })
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ValidationError")
        const failure = error as ValidationError
        expect(failure.entityType).toBe("DiagUnique")
        expect(failure.operation).toBe("put")
        // Index 0 of the transaction is the item itself, not its sentinel.
        expect(String(failure.cause)).toContain(
          "the item of the item, at pk=$myapp#v1#diagunique#userid_u-1",
        )
        expect(((failure.cause as Error).cause as DynamoError).cause).toBe(rejection)
        // A diagnosed limit is terminal: never retried as a lost race.
        expect(mockTransactWriteItems).toHaveBeenCalledOnce()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect(
      "transaction put: a sentinel conflict beside a size reason is still the conflict",
      () =>
        Effect.gen(function* () {
          mockTransactWriteItems.mockRejectedValueOnce(
            awsTransactionCanceled([
              { Code: "ValidationError", Message: DDB_ITEM_SIZE },
              { Code: "ConditionalCheckFailed" },
            ]),
          )
          mockGetItem.mockResolvedValue({})
          const error = yield* UniqueItems.put({
            userId: "u-1",
            email: "a@x.io",
            displayName: "Alice",
            role: "admin",
          })
            .asEffect()
            .pipe(Effect.flip)
          expect(error._tag).toBe("UniqueConstraintViolation")
        }).pipe(Effect.provide(TestLayer)),
    )

    const RetainItems = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "DiagRetain",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
        versioned: { retain: true },
      }),
    )
    const storedRetainItem = () => ({
      Item: toAttributeMap({
        itemId: "i-1",
        name: "Original",
        createdAt: "2024-01-15T00:00:00Z",
        updatedAt: "2024-01-15T00:00:00Z",
        version: 1,
        pk: "$myapp#v1#diagretain#itemid_i-1",
        sk: "$myapp#v1#diagretain",
        __edd_e__: "DiagRetain",
      }),
    })

    it.effect(
      "transaction update: a cancellation reason for an item grown too large is named by index",
      () =>
        Effect.gen(function* () {
          mockGetItem.mockResolvedValueOnce(storedRetainItem())
          const rejection = awsTransactionCanceled([
            { Code: "ValidationError", Message: DDB_ITEM_SIZE_UPDATE },
            { Code: "None" },
          ])
          mockTransactWriteItems.mockRejectedValueOnce(rejection)
          const error = yield* RetainItems.update({ itemId: "i-1" })
            .pipe(Entity.set({ name: "y".repeat(1000) }))
            .asEffect()
            .pipe(Effect.flip)
          expect(error._tag).toBe("ValidationError")
          const failure = error as ValidationError
          expect(failure.entityType).toBe("DiagRetain")
          expect(failure.operation).toBe("update")
          expect(String(failure.cause)).toContain(
            "the item of the item, at pk=$myapp#v1#diagretain#itemid_i-1",
          )
          expect(mockTransactWriteItems).toHaveBeenCalledOnce()
        }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("transaction update: an unrecognised cancellation passes through", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce(storedRetainItem())
        const rejection = awsTransactionCanceled([{ Code: "ThrottlingError" }, { Code: "None" }])
        mockTransactWriteItems.mockRejectedValueOnce(rejection)
        const error = yield* RetainItems.update({ itemId: "i-1" })
          .pipe(Entity.set({ name: "z" }))
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("DynamoError")
        expect((error as DynamoError).cause).toBe(rejection)
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  describe("update", () => {
    const SimpleEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    it.effect("updates an item and returns the new record", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            itemId: "i-1",
            name: "Updated",
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            __edd_e__: "SimpleItem",
          }),
        })

        const result = yield* SimpleEntity.update({ itemId: "i-1" }).pipe(
          Entity.set({ name: "Updated" }),
          Entity.asModel,
        )
        expect(result.name).toBe("Updated")

        expect(mockUpdateItem).toHaveBeenCalledOnce()
        const call = mockUpdateItem.mock.calls[0]![0]
        expect(call.TableName).toBe("test-table")
        expect(call.ReturnValues).toBe("ALL_NEW")
        expect(call.UpdateExpression).toContain("SET")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("includes version increment when versioned", () =>
      Effect.gen(function* () {
        const VerEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "VerItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: true,
          }),
        )

        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            itemId: "i-1",
            name: "Updated",
            version: 2,
            pk: "$myapp#v1#veritem#i-1",
            sk: "$myapp#v1#veritem",
            __edd_e__: "VerItem",
          }),
        })

        const result = yield* VerEntity.update({ itemId: "i-1" }).pipe(
          Entity.set({ name: "Updated" }),
          Entity.asRecord,
        )
        expect(result.version).toBe(2)

        const call = mockUpdateItem.mock.calls[0]![0]
        expect(call.UpdateExpression).toContain("+ :vinc")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("adds optimistic lock condition when expectedVersion provided", () =>
      Effect.gen(function* () {
        const VerEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "VerItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: true,
          }),
        )

        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            itemId: "i-1",
            name: "Updated",
            version: 4,
            pk: "$myapp#v1#veritem#i-1",
            sk: "$myapp#v1#veritem",
            __edd_e__: "VerItem",
          }),
        })

        yield* VerEntity.update({ itemId: "i-1" }).pipe(
          Entity.set({ name: "Updated" }),
          Entity.expectedVersion(3),
          Entity.asModel,
        )

        const call = mockUpdateItem.mock.calls[0]![0]
        expect(call.ConditionExpression).toContain("#condVer = :expectedVer")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("returns OptimisticLockError on version conflict", () =>
      Effect.gen(function* () {
        const VerEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "VerItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: true,
          }),
        )

        const condError = new Error("ConditionalCheckFailedException")
        ;(condError as any).name = "ConditionalCheckFailedException"
        // ALL_OLD on the failed condition: the item, at another version.
        ;(condError as any).Item = toAttributeMap({ itemId: "i-1", version: 5 })
        mockUpdateItem.mockRejectedValueOnce(condError)

        const error = yield* VerEntity.update({ itemId: "i-1" })
          .pipe(Entity.set({ name: "Updated" }), Entity.expectedVersion(3))
          .asEffect()
          .pipe(Effect.flip)

        expect(error._tag).toBe("OptimisticLockError")
        if (error._tag === "OptimisticLockError") {
          expect(error.expectedVersion).toBe(3)
        }
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("returns ItemNotFound when item does not exist after update", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({ Attributes: undefined })

        const error = yield* SimpleEntity.update({ itemId: "missing" })
          .pipe(Entity.set({ name: "X" }))
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ItemNotFound")
      }).pipe(Effect.provide(TestLayer)),
    )

    // Regression: update SET values marshalled via toAttributeValue previously
    // threw on Schema.Class instances because convertClassInstanceToMap was not
    // passed. https://github.com/jmenga/effect-dynamodb/issues/12
    it.effect("SET accepts a Schema.Class-valued field (nested class instance)", () => {
      class Point extends Schema.Class<Point>("Point")({
        type: Schema.Literal("Point"),
        coordinates: Schema.Array(Schema.Number),
      }) {}
      class Device extends Schema.Class<Device>("Device")({
        deviceId: Schema.String,
        location: Schema.optional(Point),
      }) {}
      const DeviceEntity = withConfig(
        Entity.make({
          model: Device,
          entityType: "Device",
          primaryKey: {
            pk: { field: "pk", composite: ["deviceId"] },
            sk: { field: "sk", composite: [] },
          },
        }),
      )

      return Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            deviceId: "d-1",
            location: { type: "Point", coordinates: [-87.6298, 41.8781] },
            pk: "$myapp#v1#device#d-1",
            sk: "$myapp#v1#device",
            __edd_e__: "Device",
          }),
        })

        const point = new Point({ type: "Point", coordinates: [-87.6298, 41.8781] })
        yield* DeviceEntity.update({ deviceId: "d-1" }).pipe(
          Entity.set({ location: point }),
          Entity.asModel,
        )

        expect(mockUpdateItem).toHaveBeenCalledOnce()
        const call = mockUpdateItem.mock.calls[0]![0]
        // The class instance marshalls as a map with the inner Point as a nested map.
        const valueKey = Object.keys(call.ExpressionAttributeValues).find(
          (k) => call.ExpressionAttributeValues[k].M,
        )
        expect(valueKey).toBeDefined()
        expect(call.ExpressionAttributeValues[valueKey!]).toEqual({
          M: {
            type: { S: "Point" },
            coordinates: { L: [{ N: "-87.6298" }, { N: "41.8781" }] },
          },
        })
      }).pipe(Effect.provide(TestLayer))
    })
  })

  // ---------------------------------------------------------------------------
  // unique constraint rotation on update
  // ---------------------------------------------------------------------------

  describe("unique constraint update rotation", () => {
    const UniqueEntity = withConfig(
      Entity.make({
        model: User,
        entityType: "UniqueUser",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        unique: { email: ["email"] },
        versioned: true,
      }),
    )

    it.effect("rotates sentinel when unique constraint field changes", () =>
      Effect.gen(function* () {
        // getItem returns current item
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            userId: "u-1",
            email: "alice@old.com",
            displayName: "Alice",
            role: "admin",
            version: 1,
            pk: "$myapp#v1#uniqueuser#u-1",
            sk: "$myapp#v1#uniqueuser",
            __edd_e__: "UniqueUser",
          }),
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* UniqueEntity.update({ userId: "u-1" }).pipe(
          Entity.set({ email: "alice@new.com" }),
          Entity.asModel,
        )

        expect(mockTransactWriteItems).toHaveBeenCalledOnce()
        expect(mockUpdateItem).not.toHaveBeenCalled()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // Items: [0] Update entity, [1] Delete old sentinel, [2] Put new sentinel
        expect(call.TransactItems).toHaveLength(3)

        // Item 0: a guarded Update of what changed, with the version condition
        // (never a Put of the whole item read — #133)
        expect(call.TransactItems[0].Update).toBeDefined()
        expect(call.TransactItems[0].Update.ConditionExpression).toContain("#ver = :expectedVer")
        expect(Object.values(call.TransactItems[0].Update.ExpressionAttributeNames)).not.toContain(
          "displayName",
        )

        // Item 1: Delete old sentinel
        expect(call.TransactItems[1].Delete).toBeDefined()
        const oldSentinelKey = call.TransactItems[1].Delete.Key
        expect(oldSentinelKey.pk.S).toContain("uniqueuser.email")
        expect(oldSentinelKey.pk.S).toContain("alice@old.com")

        // Item 2: Put new sentinel with attribute_not_exists
        expect(call.TransactItems[2].Put).toBeDefined()
        expect(call.TransactItems[2].Put.ConditionExpression).toBe(
          "attribute_not_exists(#sentinel_pk)",
        )
        expect(call.TransactItems[2].Put.ExpressionAttributeNames).toEqual({ "#sentinel_pk": "pk" })
        const newSentinelItem = call.TransactItems[2].Put.Item
        expect(newSentinelItem.pk.S).toContain("alice@new.com")
        expect(newSentinelItem.__edd_e__.S).toBe("UniqueUser._unique.email")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("uses standard updateItem when update does not touch unique fields", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            userId: "u-1",
            email: "alice@test.com",
            displayName: "Alice Updated",
            role: "admin",
            version: 2,
            pk: "$myapp#v1#uniqueuser#u-1",
            sk: "$myapp#v1#uniqueuser",
            __edd_e__: "UniqueUser",
          }),
        })

        yield* UniqueEntity.update({ userId: "u-1" }).pipe(
          Entity.set({ displayName: "Alice Updated" }),
          Entity.asModel,
        )

        expect(mockUpdateItem).toHaveBeenCalledOnce()
        expect(mockTransactWriteItems).not.toHaveBeenCalled()
        expect(mockGetItem).not.toHaveBeenCalled()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("detects UniqueConstraintViolation when new value conflicts", () =>
      Effect.gen(function* () {
        // getItem returns current item
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            userId: "u-1",
            email: "alice@old.com",
            displayName: "Alice",
            role: "admin",
            version: 1,
            pk: "$myapp#v1#uniqueuser#u-1",
            sk: "$myapp#v1#uniqueuser",
            __edd_e__: "UniqueUser",
          }),
        })

        // Transaction fails: sentinel Put at index 2 fails
        const txError = new Error("TransactionCanceledException")
        ;(txError as any).name = "TransactionCanceledException"
        ;(txError as any).CancellationReasons = [
          { Code: "None" }, // entity Put OK
          { Code: "None" }, // old sentinel Delete OK
          { Code: "ConditionalCheckFailed" }, // new sentinel Put — conflict
        ]
        mockTransactWriteItems.mockRejectedValueOnce(txError)

        const error = yield* UniqueEntity.update({ userId: "u-1" })
          .pipe(Entity.set({ email: "taken@test.com" }))
          .asEffect()
          .pipe(Effect.flip)

        expect(error._tag).toBe("UniqueConstraintViolation")
        if (error._tag === "UniqueConstraintViolation") {
          expect(error.constraint).toBe("email")
          expect(error.fields).toEqual({ email: "taken@test.com" })
        }
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("skips sentinel rotation when unique field value is unchanged", () =>
      Effect.gen(function* () {
        // getItem returns current item
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            userId: "u-1",
            email: "alice@test.com",
            displayName: "Alice",
            role: "admin",
            version: 1,
            pk: "$myapp#v1#uniqueuser#u-1",
            sk: "$myapp#v1#uniqueuser",
            __edd_e__: "UniqueUser",
          }),
        })
        mockUpdateItem.mockImplementationOnce(async () => ({
          Attributes: toAttributeMap({
            userId: "u-1",
            email: "alice@test.com",
            displayName: "Alice",
            role: "admin",
            version: 1,
            pk: "$myapp#v1#uniqueuser#u-1",
            sk: "$myapp#v1#uniqueuser",
            __edd_e__: "UniqueUser",
          }),
        }))

        // Update email to the same value — still reads the item (the field is
        // in the update payload) but writes no sentinel Delete/Put since the
        // value didn't change: one guarded UpdateItem, no transaction.
        yield* UniqueEntity.update({ userId: "u-1" }).pipe(
          Entity.set({ email: "alice@test.com" }),
          Entity.asModel,
        )

        expect(mockTransactWriteItems).not.toHaveBeenCalled()
        expect(mockUpdateItem).toHaveBeenCalledOnce()
        const call = mockUpdateItem.mock.calls[0]![0]
        expect(call.ConditionExpression).toContain("#ver = :expectedVer")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("combines retain snapshot with sentinel rotation", () =>
      Effect.gen(function* () {
        const RetainUniqueEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "RetainUniqueUser",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            unique: { email: ["email"] },
            versioned: { retain: true },
          }),
        )

        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            userId: "u-1",
            email: "alice@old.com",
            displayName: "Alice",
            role: "admin",
            version: 1,
            pk: "$myapp#v1#retainuniqueuser#u-1",
            sk: "$myapp#v1#retainuniqueuser",
            __edd_e__: "RetainUniqueUser",
          }),
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* RetainUniqueEntity.update({ userId: "u-1" }).pipe(
          Entity.set({ email: "alice@new.com" }),
          Entity.asModel,
        )

        expect(mockTransactWriteItems).toHaveBeenCalledOnce()
        const call = mockTransactWriteItems.mock.calls[0]![0]
        // Items: [0] Update entity, [1] Put snapshot, [2] Delete old sentinel, [3] Put new sentinel
        expect(call.TransactItems).toHaveLength(4)
        expect(call.TransactItems[0].Update).toBeDefined() // entity
        expect(call.TransactItems[1].Put).toBeDefined() // snapshot
        expect(call.TransactItems[2].Delete).toBeDefined() // old sentinel
        expect(call.TransactItems[3].Put).toBeDefined() // new sentinel
        expect(call.TransactItems[3].Put.ConditionExpression).toBe(
          "attribute_not_exists(#sentinel_pk)",
        )
        expect(call.TransactItems[3].Put.ExpressionAttributeNames).toEqual({ "#sentinel_pk": "pk" })
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // delete operation
  // ---------------------------------------------------------------------------

  describe("delete", () => {
    const SimpleEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    it.effect("deletes an item", () =>
      Effect.gen(function* () {
        mockDeleteItem.mockResolvedValueOnce({})

        yield* SimpleEntity.delete({ itemId: "i-1" }).asEffect()

        expect(mockDeleteItem).toHaveBeenCalledOnce()
        const call = mockDeleteItem.mock.calls[0]![0]
        expect(call.TableName).toBe("test-table")
        expect(call.Key.pk.S).toBe("$myapp#v1#simpleitem#itemid_i-1")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("uses transactWriteItems when unique constraints exist", () =>
      Effect.gen(function* () {
        const UniqueEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "UniqueUser",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            unique: { email: ["email"] },
          }),
        )

        // getItem to find the item data for sentinel cleanup
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            userId: "u-1",
            email: "alice@test.com",
            displayName: "Alice",
            role: "admin",
            pk: "$myapp#v1#uniqueuser#u-1",
            sk: "$myapp#v1#uniqueuser",
            __edd_e__: "UniqueUser",
          }),
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* UniqueEntity.delete({ userId: "u-1" }).asEffect()

        expect(mockTransactWriteItems).toHaveBeenCalledOnce()
        const call = mockTransactWriteItems.mock.calls[0]![0]
        // Should have 2 items: delete entity + delete sentinel
        expect(call.TransactItems).toHaveLength(2)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("propagates DynamoError from client", () =>
      Effect.gen(function* () {
        mockDeleteItem.mockRejectedValueOnce(new Error("connection refused"))

        const error = yield* SimpleEntity.delete({ itemId: "i-1" }).asEffect().pipe(Effect.flip)
        expect(error._tag).toBe("DynamoError")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // query operation
  // ---------------------------------------------------------------------------

  describe("query", () => {
    it("returns a Query object from query accessor", () => {
      const UserEntity = withConfig(
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            byEmail: {
              name: "gsi1",
              pk: { field: "gsi1pk", composite: ["email"] },
              sk: { field: "gsi1sk", composite: [] },
            },
          },
        }),
      )

      const q = UserEntity.query.byEmail({ email: "test@example.com" })
      expect(Query.isQuery(q)).toBe(true)
      expect(q._state.indexName).toBe("gsi1")
      expect(q._state.pkValue).toContain("test@example.com")
      expect(q._state.entityTypes).toEqual(["User"])
    })

    it("query can be composed with combinators", () => {
      const UserEntity = withConfig(
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            byRole: {
              name: "gsi2",
              pk: { field: "gsi2pk", composite: ["role"] },
              sk: { field: "gsi2sk", composite: ["userId"] },
            },
          },
        }),
      )

      const q = UserEntity.query
        .byRole({ role: "admin" })
        .pipe(Query.where({ beginsWith: "$myapp" }), Query.limit(10), Query.reverse)

      expect(q._state.limitValue).toBe(10)
      expect(q._state.scanForward).toBe(false)
      expect(q._state.skConditions).toHaveLength(1)
    })

    it.effect("executes a query through DynamoClient", () =>
      Effect.gen(function* () {
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              userId: "u-1",
              email: "alice@test.com",
              displayName: "Alice",
              role: "admin",
              pk: "$myapp#v1#user#u-1",
              sk: "$myapp#v1#user",
              gsi1pk: "$myapp#v1#user#alice@test.com",
              gsi1sk: "$myapp#v1#user",
              __edd_e__: "User",
            }),
          ],
          LastEvaluatedKey: undefined,
        })

        const UserEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "User",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            indexes: {
              byEmail: {
                name: "gsi1",
                pk: { field: "gsi1pk", composite: ["email"] },
                sk: { field: "gsi1sk", composite: [] },
              },
            },
          }),
        )

        const q = UserEntity.query.byEmail({ email: "alice@test.com" })
        const results = yield* Query.collect(q)

        expect(results).toHaveLength(1)
        expect(results[0]!.userId).toBe("u-1")
      }).pipe(Effect.provide(TestLayer)),
    )

    it("query with PK-only params does not add SK condition", () => {
      const UserEntity = withConfig(
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            byRole: {
              name: "gsi2",
              pk: { field: "gsi2pk", composite: ["role"] },
              sk: { field: "gsi2sk", composite: ["userId"] },
            },
          },
        }),
      )

      const q = UserEntity.query.byRole({ role: "admin" })
      expect(q._state.skConditions).toHaveLength(0)
    })

    const partialPinOf = (escapeKeys: boolean) => {
      const UserEntity = Entity.make({
        model: User,
        entityType: "User",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        indexes: {
          byRole: {
            name: "gsi2",
            pk: { field: "gsi2pk", composite: ["role"] },
            sk: { field: "gsi2sk", composite: ["userId", "email"] },
          },
        },
      })
      UserEntity._configure(
        DynamoSchema.make({ name: "myapp", version: 1, escapeKeys }),
        MainTable.Tag,
      )
      const q = UserEntity.query.byRole({ role: "admin", userId: "u-1" })
      expect(q._state.skConditions).toHaveLength(1)
      return q._state.skConditions[0]!.condition
    }

    it("with escapeKeys, query with PK + partial SK params selects the prefix and what is below it", () => {
      const { between } = partialPinOf(true) as { between: readonly [string, string] }
      expect(between[0]).toContain("u-1")
      expect(between[1]).toBe(`${between[0]}#\uFFFF`)
    })

    it("without escapeKeys, query with PK + partial SK params is begins_with the prefix", () => {
      const { beginsWith } = partialPinOf(false) as { beginsWith: string }
      expect(beginsWith).toContain("u-1")
      expect(beginsWith.endsWith("#")).toBe(true)
    })

    it("query with PK + full SK composites matches the complete key with eq", () => {
      const UserEntity = withConfig(
        Entity.make({
          model: User,
          entityType: "User",
          primaryKey: {
            pk: { field: "pk", composite: ["userId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            byRole: {
              name: "gsi2",
              pk: { field: "gsi2pk", composite: ["role"] },
              sk: { field: "gsi2sk", composite: ["userId", "email"] },
            },
          },
        }),
      )

      const q = UserEntity.query.byRole({
        role: "admin",
        userId: "u-1",
        email: "test@example.com",
      })
      expect(q._state.skConditions).toHaveLength(1)
      // Every SK composite given: an exact `=` on the complete key — a
      // `begins_with` would also match a longer email.
      const eq = (q._state.skConditions[0]!.condition as { eq: string }).eq
      expect(eq).toContain("u-1")
      expect(eq.endsWith("test@example.com")).toBe(true)
    })
  })

  // ---------------------------------------------------------------------------
  // scan operation
  // ---------------------------------------------------------------------------

  describe("scan", () => {
    const mockScan = vi.fn()

    const ScanTestDynamoClient = mockDynamoClientLayer({
      scan: (input) =>
        Effect.tryPromise({
          try: () => mockScan(input),
          catch: (e) => new DynamoError({ operation: "Scan", cause: e }),
        }),
    })

    const ScanTestLayer = Layer.merge(ScanTestDynamoClient, TestTableConfig)

    const SimpleEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    beforeEach(() => {
      mockScan.mockReset()
    })

    it("returns a Query with isScan = true", () => {
      const q = SimpleEntity.scan()
      expect(Query.isQuery(q)).toBe(true)
      expect(q._state.isScan).toBe(true)
    })

    it("filters by entity type", () => {
      const q = SimpleEntity.scan()
      expect(q._state.entityTypes).toEqual(["SimpleItem"])
    })

    it.effect("calls scan instead of query", () =>
      Effect.gen(function* () {
        mockScan.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#simpleitem#i-1",
              sk: "$myapp#v1#simpleitem",
              itemId: "i-1",
              name: "Test",
              __edd_e__: "SimpleItem",
            }),
          ],
        })

        const results = yield* SimpleEntity.scan().pipe(Query.collect)

        expect(mockScan).toHaveBeenCalledOnce()
        expect(results).toHaveLength(1)
      }).pipe(Effect.provide(ScanTestLayer)),
    )

    it.effect("scan supports filter combinator", () =>
      Effect.gen(function* () {
        mockScan.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#simpleitem#i-1",
              sk: "$myapp#v1#simpleitem",
              itemId: "i-1",
              name: "Test",
              __edd_e__: "SimpleItem",
            }),
          ],
        })

        yield* SimpleEntity.scan().pipe(SimpleEntity.filter({ name: "Test" }), Query.collect)

        const input = mockScan.mock.calls[0]![0]
        expect(input.FilterExpression).toContain("=")
        expect(Object.values(input.ExpressionAttributeNames)).toContain("name")
      }).pipe(Effect.provide(ScanTestLayer)),
    )

    it.effect("scan supports limit", () =>
      Effect.gen(function* () {
        mockScan.mockResolvedValueOnce({ Items: [] })

        yield* SimpleEntity.scan().pipe(Query.limit(5), Query.collect)

        const input = mockScan.mock.calls[0]![0]
        expect(input.Limit).toBe(5)
      }).pipe(Effect.provide(ScanTestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // condition combinator
  // ---------------------------------------------------------------------------

  describe("condition", () => {
    const SimpleEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    it.effect("adds ConditionExpression to put (data-last)", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValueOnce({})

        yield* SimpleEntity.put({ itemId: "i-1", name: "Test" }).pipe(
          SimpleEntity.condition({ status: "draft" }),
          Entity.asModel,
        )

        expect(mockPutItem).toHaveBeenCalledOnce()
        const input = mockPutItem.mock.calls[0]![0]
        expect(input.ConditionExpression).toBeDefined()
        expect(input.ConditionExpression).toContain("=")
        // Expr compiler uses #eN = :eN placeholders
        expect(Object.values(input.ExpressionAttributeNames)).toContain("status")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("adds ConditionExpression to put (pipe style)", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValueOnce({})

        yield* SimpleEntity.put({ itemId: "i-1", name: "Test" })
          .pipe(SimpleEntity.condition({ status: "draft" }))
          .asEffect()

        expect(mockPutItem).toHaveBeenCalledOnce()
        const input = mockPutItem.mock.calls[0]![0]
        expect(input.ConditionExpression).toContain("=")
        expect(Object.values(input.ExpressionAttributeNames)).toContain("status")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("adds ConditionExpression to delete", () =>
      Effect.gen(function* () {
        mockDeleteItem.mockResolvedValueOnce({})

        yield* SimpleEntity.delete({ itemId: "i-1" })
          .pipe(SimpleEntity.condition({ status: "draft" }))
          .asEffect()

        expect(mockDeleteItem).toHaveBeenCalledOnce()
        const input = mockDeleteItem.mock.calls[0]![0]
        expect(input.ConditionExpression).toContain("=")
        expect(Object.values(input.ExpressionAttributeNames)).toContain("status")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("adds ConditionExpression to update (standard path)", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            itemId: "i-1",
            name: "Updated",
            __edd_e__: "SimpleItem",
          }),
        })

        yield* SimpleEntity.update({ itemId: "i-1" }).pipe(
          Entity.set({ name: "Updated" }),
          SimpleEntity.condition({ status: "draft" }),
          Entity.asModel,
        )

        expect(mockUpdateItem).toHaveBeenCalledOnce()
        const input = mockUpdateItem.mock.calls[0]![0]
        expect(input.ConditionExpression).toContain("=")
        expect(Object.values(input.ExpressionAttributeNames)).toContain("status")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("condition composes with expectedVersion on update", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            itemId: "i-1",
            name: "Updated",
            __edd_e__: "SimpleItem",
          }),
        })

        const VersionedEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SimpleItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: true,
          }),
        )

        yield* VersionedEntity.update({ itemId: "i-1" }).pipe(
          Entity.set({ name: "Updated" }),
          Entity.expectedVersion(3),
          VersionedEntity.condition({ status: "draft" }),
          Entity.asModel,
        )

        const input = mockUpdateItem.mock.calls[0]![0]
        // Should contain both version check AND user condition
        expect(input.ConditionExpression).toContain("#condVer = :expectedVer")
        expect(input.ConditionExpression).toContain("AND")
        expect(Object.values(input.ExpressionAttributeNames)).toContain("status")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("put returns ConditionalCheckFailed on condition failure", () =>
      Effect.gen(function* () {
        const err = Object.assign(new Error("conditional"), {
          name: "ConditionalCheckFailedException",
        })
        mockPutItem.mockRejectedValueOnce(err)

        const op = SimpleEntity.put({ itemId: "i-1", name: "Test" }).pipe(
          SimpleEntity.condition((_, { notExists }) => notExists(_.itemId)),
        )
        const result = yield* Effect.flip(Entity.asModel(op))

        expect(result._tag).toBe("ConditionalCheckFailed")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("delete returns ConditionalCheckFailed on condition failure", () =>
      Effect.gen(function* () {
        const err = Object.assign(new Error("conditional"), {
          name: "ConditionalCheckFailedException",
        })
        mockDeleteItem.mockRejectedValueOnce(err)

        const del = SimpleEntity.delete({ itemId: "i-1" }).pipe(
          SimpleEntity.condition({ status: "draft" }),
        )
        const result = yield* Effect.flip(del.asEffect())

        expect(result._tag).toBe("ConditionalCheckFailed")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // create operation
  // ---------------------------------------------------------------------------

  describe("create", () => {
    const SimpleEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    it.effect("succeeds for a new item", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValueOnce({})

        const result = yield* SimpleEntity.create({ itemId: "i-1", name: "New Item" }).asEffect()

        expect(result.itemId).toBe("i-1")
        expect(result.name).toBe("New Item")
        expect(mockPutItem).toHaveBeenCalledOnce()
        // Should include attribute_not_exists condition
        const input = mockPutItem.mock.calls[0]![0]
        expect(input.ConditionExpression).toBeDefined()
        expect(input.ConditionExpression).toContain("attribute_not_exists")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("fails with ConditionalCheckFailed on duplicate key", () =>
      Effect.gen(function* () {
        const err = Object.assign(new Error("conditional"), {
          name: "ConditionalCheckFailedException",
        })
        mockPutItem.mockRejectedValueOnce(err)

        const op = SimpleEntity.create({ itemId: "i-1", name: "Duplicate" })
        const result = yield* Effect.flip(Entity.asModel(op))

        expect(result._tag).toBe("ConditionalCheckFailed")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("works with timestamps enabled", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValueOnce({})

        const TimestampedEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SimpleItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            timestamps: true,
          }),
        )

        const result = yield* TimestampedEntity.create({ itemId: "i-1", name: "Timestamped" }).pipe(
          Entity.asRecord,
        )

        expect(result.itemId).toBe("i-1")
        expect(result.createdAt).toBeDefined()
        expect(result.updatedAt).toBeDefined()
        // Condition should still be present
        const input = mockPutItem.mock.calls[0]![0]
        expect(input.ConditionExpression).toContain("attribute_not_exists")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("works with versioned entity", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValueOnce({})

        const VersionedEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SimpleItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: true,
          }),
        )

        const result = yield* VersionedEntity.create({ itemId: "i-1", name: "Versioned" }).pipe(
          Entity.asRecord,
        )

        expect(result.itemId).toBe("i-1")
        expect(result.version).toBe(1)
        const input = mockPutItem.mock.calls[0]![0]
        expect(input.ConditionExpression).toContain("attribute_not_exists")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("condition on pk and sk fields", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValueOnce({})

        yield* SimpleEntity.create({ itemId: "i-1", name: "Test" }).asEffect()

        const input = mockPutItem.mock.calls[0]![0]
        // Should reference both pk and sk fields in the condition
        expect(input.ConditionExpression).toContain("attribute_not_exists")
        // ExpressionAttributeNames maps the placeholders to actual field names
        const names = input.ExpressionAttributeNames ?? {}
        const nameValues = Object.values(names) as string[]
        expect(nameValues).toContain("pk")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // Rich update operations
  // ---------------------------------------------------------------------------

  describe("rich update operations", () => {
    const SimpleEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    const standardUpdateResult = {
      Attributes: toAttributeMap({
        pk: "$myapp#v1#simpleitem#i-1",
        sk: "$myapp#v1#simpleitem",
        itemId: "i-1",
        name: "Test",
        __edd_e__: "SimpleItem",
      }),
    }

    it.effect("remove produces REMOVE clause", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce(standardUpdateResult)

        yield* SimpleEntity.update({ itemId: "i-1" }).pipe(
          Entity.remove(["nickname"]),
          Entity.asModel,
        )

        const input = mockUpdateItem.mock.calls[0]![0]
        expect(input.UpdateExpression).toContain("REMOVE")
        // nickname should be referenced via expression attribute name
        expect(Object.values(input.ExpressionAttributeNames)).toContain("nickname")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("add produces ADD clause", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce(standardUpdateResult)

        yield* SimpleEntity.update({ itemId: "i-1" }).pipe(
          Entity.add({ score: 10 }),
          Entity.asModel,
        )

        const input = mockUpdateItem.mock.calls[0]![0]
        expect(input.UpdateExpression).toContain("ADD")
        expect(Object.values(input.ExpressionAttributeNames)).toContain("score")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("subtract produces SET #field = #field - :val", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce(standardUpdateResult)

        yield* SimpleEntity.update({ itemId: "i-1" }).pipe(
          Entity.subtract({ score: 5 }),
          Entity.asModel,
        )

        const input = mockUpdateItem.mock.calls[0]![0]
        expect(input.UpdateExpression).toMatch(/SET.*#u\d+ = #u\d+ - :u\d+/)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("append produces SET #field = list_append(#field, :val)", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce(standardUpdateResult)

        yield* SimpleEntity.update({ itemId: "i-1" }).pipe(
          Entity.append({ tags: ["new-tag"] }),
          Entity.asModel,
        )

        const input = mockUpdateItem.mock.calls[0]![0]
        expect(input.UpdateExpression).toMatch(/SET.*list_append/)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("deleteFromSet produces DELETE clause", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce(standardUpdateResult)

        yield* SimpleEntity.update({ itemId: "i-1" }).pipe(
          Entity.deleteFromSet({ tags: new Set(["old-tag"]) }),
          Entity.asModel,
        )

        const input = mockUpdateItem.mock.calls[0]![0]
        expect(input.UpdateExpression).toContain("DELETE")
        expect(Object.values(input.ExpressionAttributeNames)).toContain("tags")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("multiple rich ops compose together", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce(standardUpdateResult)

        yield* SimpleEntity.update({ itemId: "i-1" }).pipe(
          Entity.set({ name: "Updated" }),
          // An attribute the model doesn't declare: allowed, past the types.
          Entity.remove(["obsoleteField"] as never),
          Entity.add({ viewCount: 1 }),
          Entity.asModel,
        )

        const input = mockUpdateItem.mock.calls[0]![0]
        expect(input.UpdateExpression).toContain("SET")
        expect(input.UpdateExpression).toContain("REMOVE")
        expect(input.UpdateExpression).toContain("ADD")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("rich ops compose with expectedVersion", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce(standardUpdateResult)

        const VersionedEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SimpleItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: true,
          }),
        )

        yield* VersionedEntity.update({ itemId: "i-1" }).pipe(
          Entity.remove(["nickname"]),
          Entity.expectedVersion(2),
          Entity.asModel,
        )

        const input = mockUpdateItem.mock.calls[0]![0]
        expect(input.UpdateExpression).toContain("REMOVE")
        expect(input.ConditionExpression).toContain("#condVer = :expectedVer")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("remove data-first syntax", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce(standardUpdateResult)

        yield* Entity.remove(SimpleEntity.update({ itemId: "i-1" }), ["nickname"]).asEffect()

        const input = mockUpdateItem.mock.calls[0]![0]
        expect(input.UpdateExpression).toContain("REMOVE")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("add data-first syntax", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce(standardUpdateResult)

        yield* Entity.add(SimpleEntity.update({ itemId: "i-1" }), { score: 5 }).asEffect()

        const input = mockUpdateItem.mock.calls[0]![0]
        expect(input.UpdateExpression).toContain("ADD")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("subtract and append data-first syntax", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce(standardUpdateResult)

        const op = Entity.subtract(SimpleEntity.update({ itemId: "i-1" }), { score: 3 })
        yield* Entity.append(op, { tags: ["x"] }).asEffect()

        const input = mockUpdateItem.mock.calls[0]![0]
        expect(input.UpdateExpression).toContain("SET")
        expect(input.UpdateExpression).toContain("list_append")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // EntityDelete intermediate
  // ---------------------------------------------------------------------------

  describe("EntityDelete intermediate", () => {
    const SimpleEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    it("delete returns an EntityDelete with EntityDeleteTypeId", () => {
      const deleteOp = SimpleEntity.delete({ itemId: "i-1" })
      expect(Entity.EntityDeleteTypeId in deleteOp).toBe(true)
    })

    it.effect("EntityDelete is convertible via .asEffect()", () =>
      Effect.gen(function* () {
        mockDeleteItem.mockResolvedValueOnce({})
        yield* SimpleEntity.delete({ itemId: "i-1" }).asEffect()
        expect(mockDeleteItem).toHaveBeenCalledOnce()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("EntityDelete is pipeable", () =>
      Effect.gen(function* () {
        mockDeleteItem.mockResolvedValueOnce({})
        yield* SimpleEntity.delete({ itemId: "i-1" })
          .asEffect()
          .pipe(Effect.map(() => "done"))
        expect(mockDeleteItem).toHaveBeenCalledOnce()
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // extractTransactable
  // ---------------------------------------------------------------------------

  describe("extractTransactable", () => {
    const SimpleEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    it("extracts from EntityGet", () => {
      const getOp = SimpleEntity.get({ itemId: "i-1" })
      const info = Entity.extractTransactable(getOp)
      expect(info).toBeDefined()
      expect(info!.opType).toBe("get")
      expect(info!.entity).toBe(SimpleEntity)
      expect(info!.key).toEqual({ itemId: "i-1" })
    })

    it("extracts from EntityPut", () => {
      const putOp = SimpleEntity.put({ itemId: "i-1", name: "Test" })
      const info = Entity.extractTransactable(putOp)
      expect(info).toBeDefined()
      expect(info!.opType).toBe("put")
      expect(info!.entity).toBe(SimpleEntity)
      expect(info!.input).toEqual({ itemId: "i-1", name: "Test" })
    })

    it("extracts from EntityUpdate", () => {
      const updateOp = SimpleEntity.update({ itemId: "i-1" })
      const info = Entity.extractTransactable(updateOp)
      expect(info).toBeDefined()
      expect(info!.opType).toBe("update")
      expect(info!.entity).toBe(SimpleEntity)
      expect(info!.key).toEqual({ itemId: "i-1" })
    })

    it("extracts from EntityUpdate after set", () => {
      const updateOp = SimpleEntity.update({ itemId: "i-1" }).pipe(Entity.set({ name: "Updated" }))
      const info = Entity.extractTransactable(updateOp)
      expect(info).toBeDefined()
      expect(info!.opType).toBe("update")
      expect(info!.entity).toBe(SimpleEntity)
      expect(info!.key).toEqual({ itemId: "i-1" })
    })

    it("extracts from EntityDelete", () => {
      const deleteOp = SimpleEntity.delete({ itemId: "i-1" })
      const info = Entity.extractTransactable(deleteOp)
      expect(info).toBeDefined()
      expect(info!.opType).toBe("delete")
      expect(info!.entity).toBe(SimpleEntity)
      expect(info!.key).toEqual({ itemId: "i-1" })
    })

    it("returns undefined for non-entity values", () => {
      expect(Entity.extractTransactable(null)).toBeUndefined()
      expect(Entity.extractTransactable(undefined)).toBeUndefined()
      expect(Entity.extractTransactable(42)).toBeUndefined()
      expect(Entity.extractTransactable("hello")).toBeUndefined()
      expect(Entity.extractTransactable({})).toBeUndefined()
      expect(Entity.extractTransactable(Effect.succeed(1))).toBeUndefined()
    })
  })

  // ---------------------------------------------------------------------------
  // Sparse GSI support
  // ---------------------------------------------------------------------------

  describe("sparse GSI — put", () => {
    class TenantItem extends Schema.Class<TenantItem>("TenantItem")({
      itemId: Schema.String,
      name: Schema.String,
      tenantId: Schema.optional(Schema.String),
      region: Schema.optional(Schema.String),
    }) {}

    const SparseEntity = withConfig(
      Entity.make({
        model: TenantItem,
        entityType: "TenantItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
        indexes: {
          byTenant: {
            name: "gsi1",
            pk: { field: "gsi1pk", composite: ["tenantId"] },
            sk: { field: "gsi1sk", composite: ["region"] },
          },
        },
      }),
    )

    it.effect("put with all composites includes GSI keys", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValueOnce({})

        yield* SparseEntity.put({
          itemId: "i-1",
          name: "Test",
          tenantId: "t-1",
          region: "us-east-1",
        }).asEffect()

        const call = mockPutItem.mock.calls[0]![0]
        const item = call.Item
        // Primary keys present
        expect(item.pk.S).toBe("$myapp#v1#tenantitem#itemid_i-1")
        // GSI keys present
        expect(item.gsi1pk.S).toBe("$myapp#v1#tenantitem#tenantid_t-1")
        expect(item.gsi1sk.S).toBe("$myapp#v1#tenantitem#region_us-east-1")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("put with missing GSI composites stores item without GSI keys", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValueOnce({})

        yield* SparseEntity.put({ itemId: "i-2", name: "NoTenant" }).asEffect()

        const call = mockPutItem.mock.calls[0]![0]
        const item = call.Item
        // Primary keys present
        expect(item.pk.S).toBe("$myapp#v1#tenantitem#itemid_i-2")
        expect(item.sk.S).toBe("$myapp#v1#tenantitem")
        // GSI keys absent
        expect(item.gsi1pk).toBeUndefined()
        expect(item.gsi1sk).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("put with partial GSI composites skips that GSI", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValueOnce({})

        // Only tenantId provided, region missing — sparse, so GSI keys omitted
        yield* SparseEntity.put({ itemId: "i-3", name: "PartialGSI", tenantId: "t-1" }).asEffect()

        const call = mockPutItem.mock.calls[0]![0]
        const item = call.Item
        expect(item.pk.S).toBe("$myapp#v1#tenantitem#itemid_i-3")
        expect(item.gsi1pk).toBeUndefined()
        expect(item.gsi1sk).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  describe("sparse GSI — update", () => {
    class TenantUser extends Schema.Class<TenantUser>("TenantUser")({
      userId: Schema.String,
      name: Schema.String,
      tenantId: Schema.optional(Schema.String),
      region: Schema.optional(Schema.String),
      email: Schema.String,
    }) {}

    const SparseUpdateEntity = withConfig(
      Entity.make({
        model: TenantUser,
        entityType: "TenantUser",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        indexes: {
          byTenant: {
            name: "gsi1",
            pk: { field: "gsi1pk", composite: ["tenantId"] },
            sk: { field: "gsi1sk", composite: ["region"] },
          },
        },
      }),
    )

    it.effect("update with no GSI composites succeeds without touching GSI keys", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            userId: "u-1",
            name: "Updated",
            tenantId: "t-1",
            region: "us-east-1",
            email: "a@b.com",
            pk: "$myapp#v1#tenantuser#userid_u-1",
            sk: "$myapp#v1#tenantuser",
            __edd_e__: "TenantUser",
          }),
        })

        yield* SparseUpdateEntity.update({ userId: "u-1" }).pipe(
          Entity.set({ name: "Updated" }),
          Entity.asModel,
        )

        const call = mockUpdateItem.mock.calls[0]![0]
        // Should NOT include gsi1pk or gsi1sk in the update
        const names = Object.values(call.ExpressionAttributeNames)
        expect(names).not.toContain("gsi1pk")
        expect(names).not.toContain("gsi1sk")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update with all composites of a GSI recomposes GSI keys", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            userId: "u-1",
            name: "Test",
            tenantId: "t-2",
            region: "eu-west-1",
            email: "a@b.com",
            pk: "$myapp#v1#tenantuser#userid_u-1",
            sk: "$myapp#v1#tenantuser",
            gsi1pk: "$myapp#v1#tenantuser#tenantid_t-2",
            gsi1sk: "$myapp#v1#tenantuser#region_eu-west-1",
            __edd_e__: "TenantUser",
          }),
        })

        yield* SparseUpdateEntity.update({ userId: "u-1" }).pipe(
          Entity.set({ tenantId: "t-2", region: "eu-west-1" }),
          Entity.asModel,
        )

        const call = mockUpdateItem.mock.calls[0]![0]
        // GSI keys should be in the update expression
        const names = Object.values(call.ExpressionAttributeNames) as string[]
        expect(names).toContain("gsi1pk")
        expect(names).toContain("gsi1sk")

        // Verify the GSI key values
        const nameEntries = Object.entries(call.ExpressionAttributeNames) as [string, string][]
        const gsi1pkAlias = nameEntries.find(([_, v]) => v === "gsi1pk")![0]
        const gsi1skAlias = nameEntries.find(([_, v]) => v === "gsi1sk")![0]

        // Find the matching value aliases from SET clauses
        const expr = call.UpdateExpression as string
        const gsi1pkValMatch = expr.match(
          new RegExp(`${gsi1pkAlias.replace("#", "\\#")} = (:[a-z0-9]+)`),
        )
        const gsi1skValMatch = expr.match(
          new RegExp(`${gsi1skAlias.replace("#", "\\#")} = (:[a-z0-9]+)`),
        )

        expect(gsi1pkValMatch).not.toBeNull()
        expect(gsi1skValMatch).not.toBeNull()

        const gsi1pkVal = call.ExpressionAttributeValues[gsi1pkValMatch![1]!]
        const gsi1skVal = call.ExpressionAttributeValues[gsi1skValMatch![1]!]
        expect(gsi1pkVal.S).toBe("$myapp#v1#tenantuser#tenantid_t-2")
        expect(gsi1skVal.S).toBe("$myapp#v1#tenantuser#region_eu-west-1")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect(
      "update with partial GSI composites (default preserve) touches only the provided half",
      () =>
        Effect.gen(function* () {
          mockUpdateItem.mockResolvedValueOnce({
            Attributes: toAttributeMap({
              userId: "u-1",
              name: "Test",
              tenantId: "t-2",
              region: "us-east-1",
              email: "a@b.com",
              pk: "$myapp#v1#tenantuser#userid_u-1",
              sk: "$myapp#v1#tenantuser",
              __edd_e__: "TenantUser",
            }),
          })

          // Only tenantId provided; region (sk composite) is missing. With the
          // default `preserve` policy, pk is SET (fully resolvable) and sk is
          // left alone — the stored gsi1sk is preserved. No throw.
          yield* SparseUpdateEntity.update({ userId: "u-1" }).pipe(
            Entity.set({ tenantId: "t-2" }),
            Entity.asModel,
          )

          const call = mockUpdateItem.mock.calls[0]![0]
          const names = Object.values(call.ExpressionAttributeNames) as string[]
          // pk half SET
          expect(names).toContain("gsi1pk")
          // sk half neither SET nor REMOVEd — preserved
          expect(names).not.toContain("gsi1sk")
          // No REMOVE clause for GSI fields
          const expr = call.UpdateExpression as string
          if (expr.includes("REMOVE")) {
            expect(expr).not.toMatch(/REMOVE[^S]*gsi1/)
          }
        }).pipe(Effect.provide(TestLayer)),
    )

    it.effect(
      "update with indexPolicy sparse + touched-but-can't-compose drops only that half (v1.7.1)",
      () =>
        Effect.gen(function* () {
          const SparseDropEntity = withConfig(
            Entity.make({
              model: TenantUser,
              entityType: "TenantUser",
              primaryKey: {
                pk: { field: "pk", composite: ["userId"] },
                sk: { field: "sk", composite: [] },
              },
              indexes: {
                byTenant: {
                  name: "gsi1",
                  pk: { field: "gsi1pk", composite: ["tenantId"] },
                  sk: { field: "gsi1sk", composite: ["region"] },
                  // v1.7.1: per-half SK is sparse. SK touched (via undefined)
                  // and can't compose → REMOVE gsi1sk only. pk is independent.
                  indexPolicy: { pk: "preserve", sk: "sparse" },
                },
              },
            }),
          )

          mockUpdateItem.mockResolvedValueOnce({
            Attributes: toAttributeMap({
              userId: "u-1",
              name: "Test",
              tenantId: "t-2",
              region: "us-east-1",
              email: "a@b.com",
              pk: "$myapp#v1#tenantuser#userid_u-1",
              sk: "$myapp#v1#tenantuser",
              __edd_e__: "TenantUser",
            }),
          })

          // Touch sk's region with undefined → sk evaluated. Empty leading
          // prefix → sparse → REMOVE sk only. pk touched (tenantId in
          // payload) → SET. v1.7.1 critical: pk is NOT removed.
          yield* SparseDropEntity.update({ userId: "u-1" }).pipe(
            Entity.set({ tenantId: "t-2", region: undefined }),
            Entity.asModel,
          )

          const call = mockUpdateItem.mock.calls[0]![0]
          const expr = call.UpdateExpression as string
          const eanEntries = Object.entries(call.ExpressionAttributeNames) as Array<
            [string, string]
          >
          const aliasOf = (physical: string) => eanEntries.find(([_, v]) => v === physical)?.[0]
          const gsi1pkAlias = aliasOf("gsi1pk")
          const gsi1skAlias = aliasOf("gsi1sk")
          expect(gsi1pkAlias).toBeDefined()
          expect(gsi1skAlias).toBeDefined()
          // Determine which clause each alias appears in.
          const removeIdx = expr.indexOf("REMOVE")
          const setExpr = removeIdx === -1 ? expr : expr.slice(0, removeIdx)
          const remExpr = removeIdx === -1 ? "" : expr.slice(removeIdx)
          // v1.7.1 critical: gsi1pk is SET (not REMOVE'd).
          expect(setExpr.includes(gsi1pkAlias!)).toBe(true)
          expect(remExpr.includes(gsi1pkAlias!)).toBe(false)
          // gsi1sk is REMOVE'd (not SET).
          expect(remExpr.includes(gsi1skAlias!)).toBe(true)
          expect(setExpr.includes(gsi1skAlias!)).toBe(false)
        }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update with indexPolicy preserve (explicit) leaves GSI untouched on partial", () =>
      Effect.gen(function* () {
        const ExplicitPreserveEntity = withConfig(
          Entity.make({
            model: TenantUser,
            entityType: "TenantUser",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            indexes: {
              byTenant: {
                name: "gsi1",
                pk: { field: "gsi1pk", composite: ["tenantId"] },
                sk: { field: "gsi1sk", composite: ["region"] },
                indexPolicy: { pk: "preserve", sk: "preserve" },
              },
            },
          }),
        )

        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            userId: "u-1",
            name: "Updated",
            tenantId: "t-1",
            region: "us-east-1",
            email: "a@b.com",
            pk: "$myapp#v1#tenantuser#userid_u-1",
            sk: "$myapp#v1#tenantuser",
            __edd_e__: "TenantUser",
          }),
        })

        // region missing, tenantId provided — pk set, sk untouched (preserve).
        yield* ExplicitPreserveEntity.update({ userId: "u-1" }).pipe(
          Entity.set({ tenantId: "t-2" }),
          Entity.asModel,
        )

        const call = mockUpdateItem.mock.calls[0]![0]
        const names = Object.values(call.ExpressionAttributeNames) as string[]
        expect(names).toContain("gsi1pk")
        expect(names).not.toContain("gsi1sk")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect(
      "remove of GSI composite cascades to that half's GSI key only (per-half — v1.7.1)",
      () =>
        Effect.gen(function* () {
          // v1.7.1: cascade is per-half. tenantId is in pk composites of
          // byTenant (pk=[tenantId], sk=[region]). PK touched via removedSet,
          // can't compose → preserve + cascade override → REMOVE gsi1pk.
          // SK untouched (region not in payload, not in removedSet) → noop.
          //
          // (v1.7.0 would have REMOVE'd both halves via the GSI-wide cascade.
          // This test asserts the v1.7.1 behavior change.)
          mockUpdateItem.mockResolvedValueOnce({
            Attributes: toAttributeMap({
              userId: "u-1",
              name: "Test",
              tenantId: "t-1",
              region: "us-east-1",
              email: "a@b.com",
              pk: "$myapp#v1#tenantuser#u-1",
              sk: "$myapp#v1#tenantuser",
              __edd_e__: "TenantUser",
            }),
          })

          yield* SparseUpdateEntity.update({ userId: "u-1" }).pipe(
            Entity.remove(["tenantId"]),
            Entity.asModel,
          )

          const call = mockUpdateItem.mock.calls[0]![0]
          const names = call.ExpressionAttributeNames as Record<string, string>
          const nameValues = Object.values(names)
          // The removed attribute itself.
          expect(nameValues).toContain("tenantId")
          // pk's GSI key REMOVE'd via per-half cascade override.
          expect(nameValues).toContain("gsi1pk")
          // sk's GSI key NOT addressed (region untouched per the per-half gate).
          expect(nameValues).not.toContain("gsi1sk")
          const expr = call.UpdateExpression as string
          expect(expr).toContain("REMOVE")
        }).pipe(Effect.provide(TestLayer)),
    )

    it.effect(
      "remove of one GSI composite affects only the cascaded half on the multi-composite GSI; other GSI's empty-composite half is always evaluated (v1.7.3)",
      () =>
        Effect.gen(function* () {
          // Entity with two GSIs:
          //   byTenant — both halves have non-empty composites (multi-writer
          //              protection applies)
          //   byDepartment — pk: [department], sk: { composite: [] } (the SK
          //              is an empty-composite half — v1.7.3 #46 case)
          class MultiGsiUser extends Schema.Class<MultiGsiUser>("MultiGsiUser")({
            userId: Schema.String,
            name: Schema.String,
            tenantId: Schema.optional(Schema.String),
            region: Schema.String,
            department: Schema.String,
          }) {}

          const MultiGsiEntity = withConfig(
            Entity.make({
              model: MultiGsiUser,
              entityType: "MultiGsiUser",
              primaryKey: {
                pk: { field: "pk", composite: ["userId"] },
                sk: { field: "sk", composite: [] },
              },
              indexes: {
                byTenant: {
                  name: "gsi1",
                  pk: { field: "gsi1pk", composite: ["tenantId"] },
                  sk: { field: "gsi1sk", composite: ["region"] },
                },
                byDepartment: {
                  name: "gsi2",
                  pk: { field: "gsi2pk", composite: ["department"] },
                  sk: { field: "gsi2sk", composite: [] },
                },
              },
            }),
          )

          mockUpdateItem.mockResolvedValueOnce({
            Attributes: toAttributeMap({
              userId: "u-1",
              name: "Test",
              tenantId: "t-1",
              region: "us-east-1",
              department: "eng",
              pk: "$myapp#v1#multigsiuser#u-1",
              sk: "$myapp#v1#multigsiuser",
              __edd_e__: "MultiGsiUser",
            }),
          })

          // Remove tenantId. Per the v1.7.3 skip-predicate:
          //   byTenant.pk: tenantId in removedSet → !skipPk → evaluate.
          //                Can't compose without tenantId → preserve +
          //                cascade override → REMOVE gsi1pk.
          //   byTenant.sk: region not in payload, not in keyRecord, not in
          //                removedSet, length > 0 → SKIPPED (multi-writer
          //                protection — preserves #41 fix).
          //   byDepartment.pk: department not in payload, not in keyRecord,
          //                    not in removedSet, length > 0 → SKIPPED
          //                    (multi-writer protection).
          //   byDepartment.sk: length === 0 → !skipSk → evaluate. Constant
          //                    prefix → SET gsi2sk. (v1.7.3 — closes #46;
          //                    pre-v1.7.3 the empty-composite half was
          //                    silently skipped.)
          yield* MultiGsiEntity.update({ userId: "u-1" }).pipe(
            Entity.remove(["tenantId"]),
            Entity.asModel,
          )

          const call = mockUpdateItem.mock.calls[0]![0]
          const names = call.ExpressionAttributeNames as Record<string, string>
          const nameValues = Object.values(names)
          // byTenant.pk REMOVE'd via per-half cascade override.
          expect(nameValues).toContain("gsi1pk")
          // byTenant.sk SKIPPED — multi-writer protection (preserves #41).
          expect(nameValues).not.toContain("gsi1sk")
          // byDepartment.pk SKIPPED — multi-writer protection (department
          // composite not touched).
          expect(nameValues).not.toContain("gsi2pk")
          // byDepartment.sk EVALUATED — empty composite list is always
          // evaluated under v1.7.3's skip-predicate (#46 fix). The constant
          // entity prefix is SET regardless.
          expect(nameValues).toContain("gsi2sk")
        }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // Wave 1: Version Snapshots
  // ---------------------------------------------------------------------------

  describe("version snapshots (retain)", () => {
    const RetainEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "RetainItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
        versioned: { retain: true },
      }),
    )

    it.effect("put creates v1 snapshot when retain=true", () =>
      Effect.gen(function* () {
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* RetainEntity.put({ itemId: "i-1", name: "Test" }).asEffect()

        expect(mockTransactWriteItems).toHaveBeenCalledOnce()
        expect(mockPutItem).not.toHaveBeenCalled()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // Should have 2 items: main entity + v1 snapshot
        expect(call.TransactItems).toHaveLength(2)

        // First item: main entity Put
        const mainPut = call.TransactItems[0].Put
        expect(mainPut.Item.sk.S).toBe("$myapp#v1#retainitem")

        // Second item: v1 snapshot Put
        const snapshotPut = call.TransactItems[1].Put
        expect(snapshotPut.Item.sk.S).toBe("$myapp#v1#retainitem#v#0000001")
        // Snapshot should keep __edd_e__
        expect(snapshotPut.Item.__edd_e__.S).toBe("RetainItem")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("put with unique + retain creates 3+ transaction items", () =>
      Effect.gen(function* () {
        mockTransactWriteItems.mockResolvedValueOnce({})

        const UniqueRetainEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "UniqueRetain",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: { retain: true },
            unique: { email: ["email"] },
          }),
        )

        yield* UniqueRetainEntity.put({
          userId: "u-1",
          email: "alice@test.com",
          displayName: "Alice",
          role: "admin",
        }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // Should have 3 items: main entity + sentinel + v1 snapshot
        expect(call.TransactItems).toHaveLength(3)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update reads current then transacts when retain=true", () =>
      Effect.gen(function* () {
        // Mock getItem for reading current state
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            itemId: "i-1",
            name: "Original",
            createdAt: "2024-01-15T00:00:00Z",
            updatedAt: "2024-01-15T00:00:00Z",
            version: 1,
            pk: "$myapp#v1#retainitem#i-1",
            sk: "$myapp#v1#retainitem",
            __edd_e__: "RetainItem",
          }),
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* RetainEntity.update({ itemId: "i-1" }).pipe(
          Entity.set({ name: "Updated" }),
          Entity.asModel,
        )

        // Should have read current item first
        expect(mockGetItem).toHaveBeenCalledOnce()
        // Should NOT have used updateItem
        expect(mockUpdateItem).not.toHaveBeenCalled()
        // Should have used transactWriteItems
        expect(mockTransactWriteItems).toHaveBeenCalledOnce()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // 2 items: new version Put + snapshot of pre-update state
        expect(call.TransactItems).toHaveLength(2)

        // New item should have version 2
        // The live item: a guarded Update of what changed (#133)
        const newItem = updateSets(call.TransactItems[0].Update)
        expect(newItem.version!.N).toBe("2")
        expect(newItem.name!.S).toBe("Updated")

        // Snapshot should capture pre-update state (version 1, name "Original")
        const snapshotPut = call.TransactItems[1].Put
        expect(snapshotPut.Item.version.N).toBe("1")
        expect(snapshotPut.Item.name.S).toBe("Original")
        expect(snapshotPut.Item.sk.S).toBe("$myapp#v1#retainitem#v#0000001")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update with expectedVersion + retain validates atomically", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            itemId: "i-1",
            name: "Original",
            createdAt: "2024-01-15T00:00:00Z",
            updatedAt: "2024-01-15T00:00:00Z",
            version: 3,
            pk: "$myapp#v1#retainitem#i-1",
            sk: "$myapp#v1#retainitem",
            __edd_e__: "RetainItem",
          }),
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* RetainEntity.update({ itemId: "i-1" }).pipe(
          Entity.set({ name: "Updated" }),
          Entity.expectedVersion(3),
          Entity.asModel,
        )

        // The transaction's Update should have a version condition
        const call = mockTransactWriteItems.mock.calls[0]![0]
        const mainUpdate = call.TransactItems[0].Update
        expect(mainUpdate.ConditionExpression).toContain("#ver = :expectedVer")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update with wrong expectedVersion + retain fails", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            itemId: "i-1",
            name: "Original",
            createdAt: "2024-01-15T00:00:00Z",
            updatedAt: "2024-01-15T00:00:00Z",
            version: 5,
            pk: "$myapp#v1#retainitem#i-1",
            sk: "$myapp#v1#retainitem",
            __edd_e__: "RetainItem",
          }),
        })

        const error = yield* RetainEntity.update({ itemId: "i-1" })
          .pipe(Entity.set({ name: "Updated" }), Entity.expectedVersion(3))
          .asEffect()
          .pipe(Effect.flip)

        expect(error._tag).toBe("OptimisticLockError")
        if (error._tag === "OptimisticLockError") {
          expect(error.expectedVersion).toBe(3)
          expect(error.actualVersion).toBe(5)
        }
      }).pipe(Effect.provide(TestLayer)),
    )

    const storedV2 = () =>
      toAttributeMap({
        itemId: "i-1",
        name: "Second",
        version: 2,
        __edd_i__: "inc-1",
        createdAt: "2024-01-15T00:00:00Z",
        updatedAt: "2024-01-16T00:00:00Z",
        pk: "$myapp#v1#retainitem#itemid_i-1",
        sk: "$myapp#v1#retainitem",
        __edd_e__: "RetainItem",
      })

    it.effect("a hard delete snapshots the final state at its version, atomically", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({ Item: storedV2() })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* RetainEntity.delete({ itemId: "i-1" }).asEffect()

        expect(mockDeleteItem).not.toHaveBeenCalled()
        expect(mockTransactWriteItems).toHaveBeenCalledOnce()
        const items = mockTransactWriteItems.mock.calls[0]![0].TransactItems
        expect(items).toHaveLength(2)
        // The delete, guarded on the version and incarnation read.
        expect(items[0].Delete.Key.sk.S).toBe("$myapp#v1#retainitem")
        expect(items[0].Delete.ConditionExpression).toContain("#dver = :dver")
        expect(items[0].Delete.ExpressionAttributeValues[":dver"]).toEqual({ N: "2" })
        // The final state, at v#2 — under the never-overwrite snapshot guard.
        const snapshot = items[1].Put
        expect(snapshot.Item.sk.S).toBe("$myapp#v1#retainitem#v#0000002")
        expect(snapshot.Item.name.S).toBe("Second")
        expect(snapshot.ConditionExpression).toMatch(/^attribute_not_exists\(#snap\) OR \(/)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("a hard delete whose snapshot meets other history fails with nothing written", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({ Item: storedV2() })
        mockTransactWriteItems.mockRejectedValueOnce(
          Object.assign(new Error("cancelled"), {
            name: "TransactionCanceledException",
            CancellationReasons: [{ Code: "None" }, { Code: "ConditionalCheckFailed" }],
          }),
        )
        const error = yield* RetainEntity.delete({ itemId: "i-1" }).asEffect().pipe(Effect.flip)
        expect(error._tag).toBe("ValidationError")
        expect(String((error as ValidationError).cause)).toContain("version 2 snapshot")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("a hard delete of a missing retain item writes nothing", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({})
        yield* RetainEntity.delete({ itemId: "i-1" }).asEffect()
        expect(mockDeleteItem).not.toHaveBeenCalled()
        expect(mockTransactWriteItems).not.toHaveBeenCalled()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("a retain delete losing every attempt to a concurrent delete succeeds", () =>
      Effect.gen(function* () {
        // Read present each time; deleted before each write (no ALL_OLD item).
        mockGetItem.mockResolvedValue({ Item: storedV2() })
        mockTransactWriteItems.mockImplementation(async () => {
          const error = new Error("TransactionCanceledException")
          ;(error as any).name = "TransactionCanceledException"
          ;(error as any).CancellationReasons = [
            { Code: "ConditionalCheckFailed" },
            { Code: "None" },
          ]
          throw error
        })
        yield* RetainEntity.delete({ itemId: "i-1" }).asEffect()
        expect(mockTransactWriteItems).toHaveBeenCalledTimes(3)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("patch of a missing retain item fails its condition, writing nothing (#134)", () =>
      Effect.gen(function* () {
        for (const added of [undefined, {}, { name: "x" }]) {
          mockGetItem.mockResolvedValueOnce({})
          const op = RetainEntity.patch({ itemId: "i-1" }).pipe(Entity.set({ name: "n" }))
          const error = yield* (added === undefined ? op : op.pipe(RetainEntity.condition(added)))
            .asEffect()
            .pipe(Effect.flip)
          expect(error._tag).toBe("ConditionalCheckFailed")
        }
        expect(mockUpdateItem).not.toHaveBeenCalled()
        expect(mockTransactWriteItems).not.toHaveBeenCalled()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect(
      "a retain patch with path operations on a missing item fails its condition (#134)",
      () =>
        Effect.gen(function* () {
          mockGetItem.mockResolvedValueOnce({})
          const op = Entity.pathSet(RetainEntity.patch({ itemId: "i-1" }), {
            segments: ["name"],
            value: "n",
            isPath: false,
          })
          const error = yield* op.asEffect().pipe(Effect.flip)
          expect(error._tag).toBe("ConditionalCheckFailed")
          expect(mockUpdateItem).not.toHaveBeenCalled()
          expect(mockTransactWriteItems).not.toHaveBeenCalled()
        }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("deleteIfExists of a missing retain item fails its condition, writing nothing", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({})
        const error = yield* RetainEntity.deleteIfExists({ itemId: "i-1" })
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ConditionalCheckFailed")
        expect(mockDeleteItem).not.toHaveBeenCalled()
        expect(mockTransactWriteItems).not.toHaveBeenCalled()
      }).pipe(Effect.provide(TestLayer)),
    )

    describe("several items per partition: each has its own history (#133)", () => {
      class Line extends Schema.Class<Line>("Line")({
        order: Schema.String,
        line: Schema.String,
        name: Schema.String,
      }) {}
      const Lines = withConfig(
        Entity.make({
          model: Line,
          entityType: "Line",
          primaryKey: {
            pk: { field: "pk", composite: ["order"] },
            sk: { field: "sk", composite: ["line"] },
          },
          timestamps: true,
          versioned: { retain: true },
          softDelete: true,
        }),
      )
      const key = { order: "o1", line: "a" }

      it.effect("a created item's history continues from its own snapshots only", () =>
        Effect.gen(function* () {
          mockTransactWriteItems.mockResolvedValueOnce({})
          yield* Lines.put({ ...key, name: "n" }).asEffect()
          const history = mockQuery.mock.calls[0]![0]
          expect(history.ExpressionAttributeValues[":prefix"]).toEqual({
            S: "$myapp#v1#line#v#line_a#",
          })
          const [main, snapshot] = mockTransactWriteItems.mock.calls[0]![0].TransactItems
          expect(main.Put.Item.sk.S).toBe("$myapp#v1#line#line_a")
          expect(snapshot.Put.Item.sk.S).toBe("$myapp#v1#line#v#line_a#0000001")
        }).pipe(Effect.provide(TestLayer)),
      )

      const legacyRow = (sk: string, line: string, version: number) =>
        toAttributeMap({
          order: "o1",
          line,
          name: "n",
          version,
          createdAt: "2024-01-15T00:00:00Z",
          updatedAt: "2024-01-15T00:00:00Z",
          pk: "$myapp#v1#line#order_o1",
          sk,
          __edd_e__: "Line",
        })

      it.effect("getVersion falls back to the item's own unsegmented snapshot", () =>
        Effect.gen(function* () {
          // Not under the item's key; the unsegmented v#0000003 is a sibling's.
          mockGetItem
            .mockResolvedValueOnce({})
            .mockResolvedValueOnce({ Item: legacyRow("$myapp#v1#line#v#0000003", "b", 3) })
          expect((yield* Effect.flip(Lines.getVersion(key, 3).asEffect()))._tag).toBe(
            "ItemNotFound",
          )
          expect(mockGetItem.mock.calls[1]![0].Key.sk.S).toBe("$myapp#v1#line#v#0000003")
          // …and this one is the item's.
          mockGetItem
            .mockResolvedValueOnce({})
            .mockResolvedValueOnce({ Item: legacyRow("$myapp#v1#line#v#0000003", "a", 3) })
          const v3 = yield* Lines.getVersion(key, 3).pipe(Entity.asRecord)
          expect(v3.version).toBe(3)
        }).pipe(Effect.provide(TestLayer)),
      )

      it.effect("a re-created item continues past its unsegmented history too", () =>
        Effect.gen(function* () {
          mockQuery
            .mockResolvedValueOnce({ Items: [] })
            .mockResolvedValueOnce({ Items: [legacyRow("$myapp#v1#line#v#0000006", "b", 6)] })
            .mockResolvedValueOnce({
              Items: [
                legacyRow("$myapp#v1#line#v#0000006", "b", 6),
                legacyRow("$myapp#v1#line#v#0000004", "a", 4),
              ],
            })
          mockTransactWriteItems.mockResolvedValueOnce({})
          yield* Lines.create({ ...key, name: "n" }).asEffect()
          const legacy = mockQuery.mock.calls[2]![0]
          expect(legacy.KeyConditionExpression).toBe("#pk = :pk AND #sk BETWEEN :lo AND :hi")
          expect(legacy.ScanIndexForward).toBe(false)
          const [main, snapshot] = mockTransactWriteItems.mock.calls[0]![0].TransactItems
          expect(main.Put.Item.version.N).toBe("5")
          expect(snapshot.Put.Item.sk.S).toBe("$myapp#v1#line#v#line_a#0000005")
        }).pipe(Effect.provide(TestLayer)),
      )

      it.effect(
        "without unsegmented history, a create reads it with one Limit 1 keys-only query",
        () =>
          Effect.gen(function* () {
            mockTransactWriteItems.mockResolvedValueOnce({})
            yield* Lines.create({ ...key, name: "n" }).asEffect()
            expect(mockQuery).toHaveBeenCalledTimes(2)
            const probe = mockQuery.mock.calls[1]![0]
            expect(probe.KeyConditionExpression).toBe("#pk = :pk AND #sk BETWEEN :lo AND :hi")
            expect([probe.Limit, probe.ProjectionExpression]).toEqual([1, "#sk"])
          }).pipe(Effect.provide(TestLayer)),
      )

      it.effect("a segment starting with a digit is never read as unsegmented history", () =>
        Effect.gen(function* () {
          class Digit extends Schema.Class<Digit>("Digit")({
            order: Schema.String,
            "1st": Schema.String,
            name: Schema.String,
          }) {}
          const Digits = withConfig(
            Entity.make({
              model: Digit,
              entityType: "Digit",
              primaryKey: {
                pk: { field: "pk", composite: ["order"] },
                sk: { field: "sk", composite: ["1st"] },
              },
              timestamps: true,
              versioned: { retain: true },
            }),
          )
          // Another item's segmented snapshot sits inside the unsegmented range.
          const sibling = toAttributeMap({
            order: "o1",
            "1st": "b",
            name: "n",
            version: 4,
            createdAt: "2024-01-15T00:00:00Z",
            updatedAt: "2024-01-15T00:00:00Z",
            pk: "$myapp#v1#digit#order_o1",
            sk: "$myapp#v1#digit#v#1st_b#0000004",
            __edd_e__: "Digit",
          })
          mockQuery
            .mockResolvedValueOnce({ Items: [] })
            .mockResolvedValueOnce({ Items: [sibling] })
            .mockResolvedValueOnce({ Items: [sibling] })
          mockTransactWriteItems.mockResolvedValueOnce({})
          yield* Digits.create({ order: "o1", "1st": "b", name: "n" }).asEffect()
          const [main] = mockTransactWriteItems.mock.calls[0]![0].TransactItems
          // Not v5: the row is segmented, so not this item's unsegmented history.
          expect(main.Put.Item.version.N).toBe("1")
        }).pipe(Effect.provide(TestLayer)),
      )

      describe("which tombstone is found: the later, the item's own on a tie", () => {
        const tomb = (sk: string, name: string, at: string) =>
          toAttributeMap({
            order: "o1",
            line: "a",
            name,
            version: 1,
            createdAt: "2024-01-15T00:00:00Z",
            updatedAt: "2024-01-15T00:00:00Z",
            deletedAt: at,
            pk: "$myapp#v1#line#order_o1",
            sk,
            __edd_e__: "Line",
          })
        const own = (at: string) => tomb(`$myapp#v1#line#deleted#line_a#${at}`, "own", at)
        const legacy = (at: string) => tomb(`$myapp#v1#line#deleted#${at}`, "legacy", at)
        const answer = (ownRow: unknown, legacyRow: unknown) =>
          mockQuery
            .mockResolvedValueOnce({ Items: [ownRow] })
            .mockResolvedValueOnce({ Items: [legacyRow] })
            .mockResolvedValueOnce({ Items: [legacyRow] })
        const t1 = "2024-01-01T00:00:00.000Z"
        const t2 = "2024-02-01T00:00:00.000Z"
        for (const [label, ownAt, legacyAt, found] of [
          ["the item's own is later", t2, t1, "own"],
          ["the unsegmented one is later", t1, t2, "legacy"],
          ["a tie", t1, t1, "own"],
        ] as const) {
          it.effect(`deleted.get: ${label}`, () =>
            Effect.gen(function* () {
              answer(own(ownAt), legacy(legacyAt))
              const row = yield* Lines.deleted.get(key).pipe(Entity.asRecord)
              expect(row.name).toBe(found)
            }).pipe(Effect.provide(TestLayer)),
          )
          it.effect(`restore: ${label}`, () =>
            Effect.gen(function* () {
              answer(own(ownAt), legacy(legacyAt))
              mockTransactWriteItems.mockResolvedValueOnce({})
              const restored = yield* Lines.restore(key).pipe(Entity.asRecord)
              expect(restored.name).toBe(found)
              const [consumed] = mockTransactWriteItems.mock.calls[0]![0].TransactItems
              expect(consumed.Delete.Key.sk.S).toBe(
                found === "own"
                  ? `$myapp#v1#line#deleted#line_a#${ownAt}`
                  : `$myapp#v1#line#deleted#${legacyAt}`,
              )
            }).pipe(Effect.provide(TestLayer)),
          )
        }
      })

      it.effect("getVersion, versions, deleted.get and soft delete key by the item", () =>
        Effect.gen(function* () {
          mockGetItem.mockResolvedValueOnce({})
          yield* Effect.flip(Lines.getVersion(key, 3).asEffect())
          expect(mockGetItem.mock.calls[0]![0].Key.sk.S).toBe("$myapp#v1#line#v#line_a#0000003")
          const versions = Lines.versions(key)
          expect(versions._state.skConditions[0]!.condition).toEqual({
            beginsWith: "$myapp#v1#line#v#line_a#",
          })
          // The partition's tombstones are listed together, every item's.
          expect(Lines.deleted.list(key)._state.skConditions[0]!.condition).toEqual({
            beginsWith: "$myapp#v1#line#deleted#",
          })
          mockQuery.mockResolvedValueOnce({ Items: [] })
          yield* Effect.flip(Lines.deleted.get(key).asEffect())
          expect(mockQuery.mock.calls[0]![0].ExpressionAttributeValues[":skPrefix"]).toEqual({
            S: "$myapp#v1#line#deleted#line_a#",
          })

          mockGetItem.mockResolvedValueOnce({
            Item: toAttributeMap({
              ...key,
              name: "n",
              version: 2,
              __edd_i__: "inc",
              createdAt: "2024-01-15T00:00:00Z",
              updatedAt: "2024-01-15T00:00:00Z",
              pk: "$myapp#v1#line#order_o1",
              sk: "$myapp#v1#line#line_a",
              __edd_e__: "Line",
            }),
          })
          mockTransactWriteItems.mockResolvedValueOnce({})
          yield* Lines.delete(key).asEffect()
          const items = mockTransactWriteItems.mock.calls[0]![0].TransactItems
          expect(items[1].Put.Item.sk.S).toMatch(/^\$myapp#v1#line#deleted#line_a#1970-/)
          expect(items[2].Put.Item.sk.S).toBe("$myapp#v1#line#v#line_a#0000002")
        }).pipe(Effect.provide(TestLayer)),
      )
    })

    it.effect("getVersion fetches specific version snapshot", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            itemId: "i-1",
            name: "OriginalV1",
            version: 1,
            createdAt: "2024-01-15T00:00:00Z",
            updatedAt: "2024-01-15T00:00:00Z",
            pk: "$myapp#v1#retainitem#i-1",
            sk: "$myapp#v1#retainitem#v#0000001",
            __edd_e__: "RetainItem",
          }),
        })

        const result = yield* RetainEntity.getVersion({ itemId: "i-1" }, 1).pipe(Entity.asRecord)

        expect(result.itemId).toBe("i-1")
        expect(result.name).toBe("OriginalV1")

        const call = mockGetItem.mock.calls[0]![0]
        expect(call.Key.sk.S).toBe("$myapp#v1#retainitem#v#0000001")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("getVersion returns ItemNotFound for non-existent version", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({ Item: undefined })

        const error = yield* RetainEntity.getVersion({ itemId: "i-1" }, 99)
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ItemNotFound")
      }).pipe(Effect.provide(TestLayer)),
    )

    it("versions returns Query with beginsWith on version prefix", () => {
      const q = RetainEntity.versions({ itemId: "i-1" })
      expect(Query.isQuery(q)).toBe(true)
      expect(q._state.skConditions).toHaveLength(1)
      expect((q._state.skConditions[0]!.condition as any).beginsWith).toBe(
        "$myapp#v1#retainitem#v#",
      )
    })

    it.effect("BoundEntity.versions returns a fluent BoundQuery", () =>
      Effect.gen(function* () {
        // Mock 3 version snapshots returned in ascending version order
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              itemId: "i-1",
              name: "v1",
              createdAt: "2024-01-15T00:00:00Z",
              updatedAt: "2024-01-15T00:00:00Z",
              version: 1,
              pk: "$myapp#v1#retainitem#i-1",
              sk: "$myapp#v1#retainitem#v#0000001",
              __edd_e__: "RetainItem",
            }),
            toAttributeMap({
              itemId: "i-1",
              name: "v2",
              createdAt: "2024-01-15T00:00:00Z",
              updatedAt: "2024-01-16T00:00:00Z",
              version: 2,
              pk: "$myapp#v1#retainitem#i-1",
              sk: "$myapp#v1#retainitem#v#0000002",
              __edd_e__: "RetainItem",
            }),
          ],
        })

        const bound = yield* Entity.bind(RetainEntity)
        const all = yield* bound.versions({ itemId: "i-1" }).limit(10).collect()

        expect(all).toHaveLength(2)
        expect((all[0]! as { name: string }).name).toBe("v1")
        expect((all[1]! as { name: string }).name).toBe("v2")

        // Verify the underlying QueryCommandInput shape
        expect(mockQuery).toHaveBeenCalledOnce()
        const call = mockQuery.mock.calls[0]![0]
        expect(call.TableName).toBe("test-table")
        expect(call.Limit).toBe(10)
        // No IndexName — versions read from the base table
        expect(call.IndexName).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("version snapshot has _ttl when versioned with ttl", () =>
      Effect.gen(function* () {
        mockTransactWriteItems.mockResolvedValueOnce({})

        const TtlRetainEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "TtlRetain",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: { retain: true, ttl: Duration.days(90) },
          }),
        )

        yield* TtlRetainEntity.put({ itemId: "i-1", name: "Test" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        const snapshotPut = call.TransactItems[1].Put
        // Snapshot should have _ttl
        expect(snapshotPut.Item._ttl).toBeDefined()
        expect(snapshotPut.Item._ttl.N).toBeDefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("version snapshot honours TableConfig.ttlAttributeName override (#51)", () =>
      Effect.gen(function* () {
        mockTransactWriteItems.mockResolvedValueOnce({})

        const TtlRetainEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "TtlRetainCustomAttr",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: { retain: true, ttl: Duration.days(90) },
          }),
        )

        yield* TtlRetainEntity.put({ itemId: "i-1", name: "Test" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        const snapshotPut = call.TransactItems[1].Put
        // TTL written to "ttl", not "_ttl"
        expect(snapshotPut.Item.ttl).toBeDefined()
        expect(snapshotPut.Item.ttl.N).toBeDefined()
        expect(snapshotPut.Item._ttl).toBeUndefined()
      }).pipe(Effect.provide(TestLayerCustomTtl)),
    )
  })

  // ---------------------------------------------------------------------------
  // Wave 2: Soft Delete
  // ---------------------------------------------------------------------------

  describe("soft delete", () => {
    const SoftDeleteEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SoftItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
        versioned: true,
        softDelete: true,
      }),
    )

    it.effect("delete soft-deletes when configured", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            itemId: "i-1",
            name: "Test",
            createdAt: "2024-01-15T00:00:00Z",
            updatedAt: "2024-01-15T00:00:00Z",
            version: 1,
            pk: "$myapp#v1#softitem#i-1",
            sk: "$myapp#v1#softitem",
            __edd_e__: "SoftItem",
          }),
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* SoftDeleteEntity.delete({ itemId: "i-1" }).asEffect()

        expect(mockTransactWriteItems).toHaveBeenCalledOnce()
        expect(mockDeleteItem).not.toHaveBeenCalled()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // 2 items: Delete current + Put soft-deleted
        expect(call.TransactItems).toHaveLength(2)

        // First: Delete current
        expect(call.TransactItems[0].Delete).toBeDefined()

        // Second: Put soft-deleted item
        const softDeletePut = call.TransactItems[1].Put
        expect(softDeletePut.Item.deletedAt).toBeDefined()
        expect(softDeletePut.Item.sk.S).toContain("#deleted#")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("soft delete with unique constraints deletes sentinels (preserveUnique=false)", () =>
      Effect.gen(function* () {
        const SoftUniqueEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "SoftUnique",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            softDelete: true,
            unique: { email: ["email"] },
          }),
        )

        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            userId: "u-1",
            email: "alice@test.com",
            displayName: "Alice",
            role: "admin",
            pk: "$myapp#v1#softunique#u-1",
            sk: "$myapp#v1#softunique",
            __edd_e__: "SoftUnique",
          }),
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* SoftUniqueEntity.delete({ userId: "u-1" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // 3 items: Delete current + Put soft-deleted + Delete sentinel
        expect(call.TransactItems).toHaveLength(3)
        // Third item should be a Delete for the sentinel
        expect(call.TransactItems[2].Delete).toBeDefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("soft delete with preserveUnique=true keeps sentinels", () =>
      Effect.gen(function* () {
        const PreserveEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "PreserveUniq",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            softDelete: { preserveUnique: true },
            unique: { email: ["email"] },
          }),
        )

        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            userId: "u-1",
            email: "alice@test.com",
            displayName: "Alice",
            role: "admin",
            pk: "$myapp#v1#preserveuniq#u-1",
            sk: "$myapp#v1#preserveuniq",
            __edd_e__: "PreserveUniq",
          }),
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* PreserveEntity.delete({ userId: "u-1" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // 2 items only: Delete current + Put soft-deleted (no sentinel delete)
        expect(call.TransactItems).toHaveLength(2)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("soft delete writes TTL to the configured attribute name (#51)", () =>
      Effect.gen(function* () {
        const SoftDeleteTtlEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SoftItemTtl",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            softDelete: { ttl: Duration.days(30) },
          }),
        )

        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            itemId: "i-1",
            name: "Test",
            pk: "$myapp#v1#softitemttl#i-1",
            sk: "$myapp#v1#softitemttl",
            __edd_e__: "SoftItemTtl",
          }),
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* SoftDeleteTtlEntity.delete({ itemId: "i-1" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        const softDeletePut = call.TransactItems[1].Put
        // TTL written to "ttl", not "_ttl"
        expect(softDeletePut.Item.ttl).toBeDefined()
        expect(softDeletePut.Item.ttl.N).toBeDefined()
        expect(softDeletePut.Item._ttl).toBeUndefined()
      }).pipe(Effect.provide(TestLayerCustomTtl)),
    )

    it.effect("soft delete defaults TTL attribute to _ttl when override unset", () =>
      Effect.gen(function* () {
        const SoftDeleteTtlEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SoftItemDefaultTtl",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            softDelete: { ttl: Duration.days(30) },
          }),
        )

        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            itemId: "i-1",
            name: "Test",
            pk: "$myapp#v1#softitemdefaultttl#i-1",
            sk: "$myapp#v1#softitemdefaultttl",
            __edd_e__: "SoftItemDefaultTtl",
          }),
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* SoftDeleteTtlEntity.delete({ itemId: "i-1" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        const softDeletePut = call.TransactItems[1].Put
        expect(softDeletePut.Item._ttl).toBeDefined()
        expect(softDeletePut.Item._ttl.N).toBeDefined()
        expect(softDeletePut.Item.ttl).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("soft delete + retain creates version snapshot", () =>
      Effect.gen(function* () {
        const SoftRetainEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SoftRetain",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: { retain: true },
            softDelete: true,
          }),
        )

        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            itemId: "i-1",
            name: "Test",
            version: 3,
            pk: "$myapp#v1#softretain#i-1",
            sk: "$myapp#v1#softretain",
            __edd_e__: "SoftRetain",
          }),
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* SoftRetainEntity.delete({ itemId: "i-1" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // 3 items: Delete current + Put soft-deleted + Put version snapshot
        expect(call.TransactItems).toHaveLength(3)
        // Third should be the version snapshot
        const snapshotPut = call.TransactItems[2].Put
        expect(snapshotPut.Item.sk.S).toContain("#v#")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("deleted.get retrieves soft-deleted item", () =>
      Effect.gen(function* () {
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              itemId: "i-1",
              name: "Test",
              createdAt: "2024-01-15T00:00:00Z",
              updatedAt: "2024-01-15T00:00:00Z",
              version: 1,
              deletedAt: "2024-02-01T10:00:00Z",
              pk: "$myapp#v1#softitem#i-1",
              sk: "$myapp#v1#softitem#deleted#2024-02-01T10:00:00Z",
              __edd_e__: "SoftItem",
            }),
          ],
          LastEvaluatedKey: undefined,
        })

        const result = yield* SoftDeleteEntity.deleted.get({ itemId: "i-1" }).pipe(Entity.asRecord)
        expect(result.itemId).toBe("i-1")
        expect((result as any).deletedAt).toBe("2024-02-01T10:00:00Z")

        const call = mockQuery.mock.calls[0]![0]
        expect(call.KeyConditionExpression).toContain("begins_with")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("deleted.get returns ItemNotFound when not deleted", () =>
      Effect.gen(function* () {
        mockQuery.mockResolvedValueOnce({
          Items: [],
          LastEvaluatedKey: undefined,
        })

        const error = yield* SoftDeleteEntity.deleted
          .get({ itemId: "i-1" })
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ItemNotFound")
      }).pipe(Effect.provide(TestLayer)),
    )

    it("deleted.list returns Query with beginsWith on deleted prefix", () => {
      const q = SoftDeleteEntity.deleted.list({ itemId: "i-1" })
      expect(Query.isQuery(q)).toBe(true)
      expect(q._state.skConditions).toHaveLength(1)
      expect((q._state.skConditions[0]!.condition as any).beginsWith).toBe(
        "$myapp#v1#softitem#deleted#",
      )
    })

    it.effect("BoundEntity.deleted.list returns a fluent BoundQuery", () =>
      Effect.gen(function* () {
        // Mock 2 soft-deleted tombstones in the partition
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              itemId: "i-1",
              name: "first",
              createdAt: "2024-01-15T00:00:00Z",
              updatedAt: "2024-01-16T00:00:00Z",
              version: 1,
              deletedAt: "2024-01-16T00:00:00Z",
              pk: "$myapp#v1#softitem#i-1",
              sk: "$myapp#v1#softitem#deleted#2024-01-16T00:00:00Z",
              __edd_e__: "SoftItem",
            }),
            toAttributeMap({
              itemId: "i-1",
              name: "second",
              createdAt: "2024-01-17T00:00:00Z",
              updatedAt: "2024-01-18T00:00:00Z",
              version: 1,
              deletedAt: "2024-01-18T00:00:00Z",
              pk: "$myapp#v1#softitem#i-1",
              sk: "$myapp#v1#softitem#deleted#2024-01-18T00:00:00Z",
              __edd_e__: "SoftItem",
            }),
          ],
        })

        const bound = yield* Entity.bind(SoftDeleteEntity)
        const tombstones = yield* bound.deleted.list({ itemId: "i-1" }).reverse().collect()

        expect(tombstones).toHaveLength(2)
        // Verify the underlying QueryCommandInput shape
        expect(mockQuery).toHaveBeenCalledOnce()
        const call = mockQuery.mock.calls[0]![0]
        expect(call.TableName).toBe("test-table")
        // .reverse() flips ScanIndexForward to false
        expect(call.ScanIndexForward).toBe(false)
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // Wave 3: Restore + Purge
  // ---------------------------------------------------------------------------

  describe("restore", () => {
    const RestoreEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "RestoreItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
        versioned: true,
        softDelete: true,
      }),
    )

    it.effect("restore restores a soft-deleted item", () =>
      Effect.gen(function* () {
        // Query finds the soft-deleted item
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              itemId: "i-1",
              name: "Test",
              createdAt: "2024-01-15T00:00:00Z",
              updatedAt: "2024-01-15T00:00:00Z",
              version: 2,
              deletedAt: "2024-02-01T10:00:00Z",
              pk: "$myapp#v1#restoreitem#i-1",
              sk: "$myapp#v1#restoreitem#deleted#2024-02-01T10:00:00Z",
              __edd_e__: "RestoreItem",
            }),
          ],
          LastEvaluatedKey: undefined,
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        const result = yield* RestoreEntity.restore({ itemId: "i-1" }).pipe(Entity.asRecord)

        expect(result.itemId).toBe("i-1")
        expect(result.name).toBe("Test")
        expect(result.version).toBe(3) // Incremented
        expect((result as any).deletedAt).toBeUndefined()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // 2 items: Delete soft-deleted + Put restored
        expect(call.TransactItems).toHaveLength(2)

        // Restored item should have original SK
        const restoredPut = call.TransactItems[1].Put
        expect(restoredPut.Item.sk.S).toBe("$myapp#v1#restoreitem")
        // Should not have deletedAt
        expect(restoredPut.Item.deletedAt).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("restore strips the configured TTL attribute (#51)", () =>
      Effect.gen(function* () {
        // The soft-deleted item carries a "ttl" attribute (not "_ttl"). Restore
        // must strip it so the resurrected current item never inherits an
        // expiry. We seed both the legacy "_ttl" and the configured "ttl"
        // attributes on the deleted record — the restore path must strip the
        // configured name and leave the unrelated attribute untouched.
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              itemId: "i-1",
              name: "Test",
              createdAt: "2024-01-15T00:00:00Z",
              updatedAt: "2024-01-15T00:00:00Z",
              version: 2,
              deletedAt: "2024-02-01T10:00:00Z",
              _ttl: 9_999_999_999,
              ttl: 9_999_999_999,
              pk: "$myapp#v1#restoreitem#i-1",
              sk: "$myapp#v1#restoreitem#deleted#2024-02-01T10:00:00Z",
              __edd_e__: "RestoreItem",
            }),
          ],
          LastEvaluatedKey: undefined,
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* RestoreEntity.restore({ itemId: "i-1" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        const restoredPut = call.TransactItems[1].Put
        // Configured attribute name is stripped.
        expect(restoredPut.Item.ttl).toBeUndefined()
        // Legacy "_ttl" left untouched — only the configured name is the
        // contract surface.
        expect(restoredPut.Item._ttl).toBeDefined()
      }).pipe(Effect.provide(TestLayerCustomTtl)),
    )

    it.effect("restore with unique constraints re-establishes sentinels", () =>
      Effect.gen(function* () {
        const RestoreUniqueEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "RestoreUniq",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: true,
            softDelete: true,
            unique: { email: ["email"] },
          }),
        )

        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              userId: "u-1",
              email: "alice@test.com",
              displayName: "Alice",
              role: "admin",
              version: 1,
              deletedAt: "2024-02-01T10:00:00Z",
              pk: "$myapp#v1#restoreuniq#u-1",
              sk: "$myapp#v1#restoreuniq#deleted#2024-02-01T10:00:00Z",
              __edd_e__: "RestoreUniq",
            }),
          ],
          LastEvaluatedKey: undefined,
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* RestoreUniqueEntity.restore({ userId: "u-1" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // 3 items: Delete soft-deleted + Put restored + Put sentinel
        expect(call.TransactItems).toHaveLength(3)
        // Third item: sentinel Put with attribute_not_exists condition
        const sentinelPut = call.TransactItems[2].Put
        expect(sentinelPut.ConditionExpression).toContain("attribute_not_exists")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("restore fails with UniqueConstraintViolation when value is taken", () =>
      Effect.gen(function* () {
        const RestoreUniqueEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "RestoreUniq",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: true,
            softDelete: true,
            unique: { email: ["email"] },
          }),
        )

        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              userId: "u-1",
              email: "alice@test.com",
              displayName: "Alice",
              role: "admin",
              version: 1,
              deletedAt: "2024-02-01T10:00:00Z",
              pk: "$myapp#v1#restoreuniq#u-1",
              sk: "$myapp#v1#restoreuniq#deleted#2024-02-01T10:00:00Z",
              __edd_e__: "RestoreUniq",
            }),
          ],
          LastEvaluatedKey: undefined,
        })

        const txError = new Error("TransactionCanceledException")
        ;(txError as any).name = "TransactionCanceledException"
        ;(txError as any).CancellationReasons = [
          { Code: "None" }, // Delete
          { Code: "None" }, // Put restored
          { Code: "ConditionalCheckFailed" }, // Sentinel
        ]
        mockTransactWriteItems.mockRejectedValueOnce(txError)

        const error = yield* RestoreUniqueEntity.restore({ userId: "u-1" })
          .asEffect()
          .pipe(Effect.flip)

        expect(error._tag).toBe("UniqueConstraintViolation")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("restore + retain creates snapshot", () =>
      Effect.gen(function* () {
        const RestoreRetainEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "RestoreRetain",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: { retain: true },
            softDelete: true,
          }),
        )

        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              itemId: "i-1",
              name: "Test",
              version: 2,
              deletedAt: "2024-02-01T10:00:00Z",
              pk: "$myapp#v1#restoreretain#i-1",
              sk: "$myapp#v1#restoreretain#deleted#2024-02-01T10:00:00Z",
              __edd_e__: "RestoreRetain",
            }),
          ],
          LastEvaluatedKey: undefined,
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* RestoreRetainEntity.restore({ itemId: "i-1" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // 3 items: Delete soft-deleted + Put restored + Put snapshot
        expect(call.TransactItems).toHaveLength(3)
        const snapshotPut = call.TransactItems[2].Put
        expect(snapshotPut.Item.sk.S).toContain("#v#")
      }).pipe(Effect.provide(TestLayer)),
    )

    for (const preserveUnique of [false, true]) {
      it.effect(`restore renews the sentinel TTL with preserveUnique=${preserveUnique}`, () =>
        Effect.gen(function* () {
          const Users = withConfig(
            Entity.make({
              model: User,
              entityType: "TimedUser",
              primaryKey: {
                pk: { field: "pk", composite: ["userId"] },
                sk: { field: "sk", composite: [] },
              },
              softDelete: { preserveUnique },
              unique: { email: { fields: ["email"], ttl: "1 hour" } },
            }),
          )
          mockQuery.mockResolvedValueOnce({
            Items: [
              toAttributeMap({
                userId: "u-1",
                email: "alice@test.com",
                displayName: "Alice",
                role: "admin",
                deletedAt: "2024-02-01T10:00:00Z",
                pk: "$myapp#v1#timeduser#userid_u-1",
                sk: "$myapp#v1#timeduser#deleted#2024-02-01T10:00:00Z",
                __edd_e__: "TimedUser",
              }),
            ],
          })
          mockTransactWriteItems.mockResolvedValueOnce({})

          yield* TestClock.setTime(FROZEN_MS)
          yield* Users.restore({ userId: "u-1" }).asEffect()

          const item = mockTransactWriteItems.mock.calls[0]![0].TransactItems[2].Put.Item
          expect(item.ttl).toEqual({ N: String(FROZEN_SECONDS + 3600) })
          expect(item).not.toHaveProperty("_ttl")
        }).pipe(Effect.provide(TestLayerCustomTtl, { local: true })),
      )
    }

    it.effect("restore under preserveUnique re-claims the sentinel it still owns", () =>
      Effect.gen(function* () {
        // `preserveUnique` deliberately keeps the reservation across the delete,
        // so `attribute_not_exists` can never hold and EVERY restore of such an
        // entity was cancelled and reported as a violation against its own
        // reservation. The back-pointer is what distinguishes "still mine" from
        // "someone else took it".
        const PreserveRestoreEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "PreserveRestore",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            softDelete: { preserveUnique: true },
            unique: { email: ["email"] },
          }),
        )

        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              userId: "u-1",
              email: "alice@test.com",
              displayName: "Alice",
              role: "admin",
              deletedAt: "2024-02-01T10:00:00Z",
              pk: "$myapp#v1#preserverestore#userid_u-1",
              sk: "$myapp#v1#preserverestore#deleted#2024-02-01T10:00:00Z",
              __edd_e__: "PreserveRestore",
            }),
          ],
          LastEvaluatedKey: undefined,
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* PreserveRestoreEntity.restore({ userId: "u-1" }).asEffect()

        const sentinelPut = mockTransactWriteItems.mock.calls[0]![0].TransactItems[2].Put
        expect(sentinelPut.ConditionExpression).toBe(
          "attribute_not_exists(#pk) OR (#epk = :epk AND #esk = :esk)",
        )
        expect(sentinelPut.ExpressionAttributeNames).toEqual({
          "#pk": "pk",
          "#epk": "_entity_pk",
          "#esk": "_entity_sk",
        })
        // The values ARE the back-pointer this same Put writes.
        expect(sentinelPut.ExpressionAttributeValues[":epk"]).toEqual(sentinelPut.Item._entity_pk)
        expect(sentinelPut.ExpressionAttributeValues[":esk"]).toEqual(sentinelPut.Item._entity_sk)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("restore keeps the plain absence guard when preserveUnique is off", () =>
      Effect.gen(function* () {
        const RestoreUniqEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "PlainRestoreUniq",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            softDelete: true,
            unique: { email: ["email"] },
          }),
        )

        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              userId: "u-1",
              email: "alice@test.com",
              displayName: "Alice",
              role: "admin",
              deletedAt: "2024-02-01T10:00:00Z",
              pk: "$myapp#v1#plainrestoreuniq#userid_u-1",
              sk: "$myapp#v1#plainrestoreuniq#deleted#2024-02-01T10:00:00Z",
              __edd_e__: "PlainRestoreUniq",
            }),
          ],
          LastEvaluatedKey: undefined,
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* RestoreUniqEntity.restore({ userId: "u-1" }).asEffect()

        const sentinelPut = mockTransactWriteItems.mock.calls[0]![0].TransactItems[2].Put
        expect(sentinelPut.Item).toEqual(
          toAttributeMap({
            ...DynamoSchema.composeUniqueKey(AppSchema, "PlainRestoreUniq", "email", [
              "alice@test.com",
            ]),
            __edd_e__: "PlainRestoreUniq._unique.email",
            _entity_pk: "$myapp#v1#plainrestoreuniq#userid_u-1",
            _entity_sk: "$myapp#v1#plainrestoreuniq",
          }),
        )
        // The delete released the sentinel, so absence is exactly the right test
        // and no back-pointer values are sent.
        expect(sentinelPut.ConditionExpression).toBe("attribute_not_exists(#pk)")
        expect(sentinelPut.ExpressionAttributeValues).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("the restore snapshot carries neither deletedAt nor the soft-delete TTL", () =>
      Effect.gen(function* () {
        // The snapshot source is the TOMBSTONE, and it lands on the same
        // `#v#<version>` SK the delete-time snapshot used — so a dirty item here
        // REPLACED a clean snapshot with one that expires and looks deleted.
        const SnapshotRestoreEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SnapRestore",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: { retain: true },
            softDelete: { ttl: Duration.hours(1) },
          }),
        )

        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              itemId: "i-1",
              name: "Test",
              version: 1,
              deletedAt: "2024-02-01T10:00:00Z",
              _ttl: 1_706_800_000,
              pk: "$myapp#v1#snaprestore#itemid_i-1",
              sk: "$myapp#v1#snaprestore#deleted#2024-02-01T10:00:00Z",
              __edd_e__: "SnapRestore",
            }),
          ],
          LastEvaluatedKey: undefined,
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* SnapshotRestoreEntity.restore({ itemId: "i-1" }).asEffect()

        const snapshotPut = mockTransactWriteItems.mock.calls[0]![0].TransactItems[2].Put
        expect(snapshotPut.Item.sk.S).toBe("$myapp#v1#snaprestore#v#0000001")
        expect(snapshotPut.Item.deletedAt).toBeUndefined()
        // No `versioned.ttl` is configured, so the snapshot must not expire at all.
        expect(snapshotPut.Item._ttl).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("the restore snapshot still gets retain's OWN ttl when configured", () =>
      Effect.gen(function* () {
        const RetainTtlEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SnapRetainTtl",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: { retain: true, ttl: Duration.days(30) },
            softDelete: { ttl: Duration.hours(1) },
          }),
        )

        yield* TestClock.setTime(FROZEN_MS)
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              itemId: "i-1",
              name: "Test",
              version: 1,
              deletedAt: "2024-02-01T10:00:00Z",
              _ttl: 1_706_800_000,
              pk: "$myapp#v1#snapretainttl#itemid_i-1",
              sk: "$myapp#v1#snapretainttl#deleted#2024-02-01T10:00:00Z",
              __edd_e__: "SnapRetainTtl",
            }),
          ],
          LastEvaluatedKey: undefined,
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* RetainTtlEntity.restore({ itemId: "i-1" }).asEffect()

        const snapshotPut = mockTransactWriteItems.mock.calls[0]![0].TransactItems[2].Put
        // Retain's own expiry, computed from `now` — not the tombstone's.
        expect(snapshotPut.Item._ttl.N).toBe(String(FROZEN_SECONDS + 30 * 24 * 60 * 60))
        expect(snapshotPut.Item.deletedAt).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("restore returns ItemNotFound when not deleted", () =>
      Effect.gen(function* () {
        mockQuery.mockResolvedValueOnce({
          Items: [],
          LastEvaluatedKey: undefined,
        })

        const error = yield* RestoreEntity.restore({ itemId: "i-1" }).asEffect().pipe(Effect.flip)
        expect(error._tag).toBe("ItemNotFound")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  describe("purge", () => {
    const mockBatchWriteItem = vi.fn()

    const PurgeTestDynamoClient = mockDynamoClientLayer({
      putItem: (input) =>
        Effect.tryPromise({
          try: () => mockPutItem(input),
          catch: (e) => new DynamoError({ operation: "PutItem", cause: e }),
        }),
      getItem: (input) =>
        Effect.tryPromise({
          try: async () => (await mockGetItem(input)) ?? {},
          catch: (e) => new DynamoError({ operation: "GetItem", cause: e }),
        }),
      deleteItem: (input) =>
        Effect.tryPromise({
          try: () => mockDeleteItem(input),
          catch: (e) => new DynamoError({ operation: "DeleteItem", cause: e }),
        }),
      updateItem: (input) =>
        Effect.tryPromise({
          try: () => mockUpdateItem(input),
          catch: (e) => new DynamoError({ operation: "UpdateItem", cause: e }),
        }),
      query: (input) =>
        Effect.tryPromise({
          try: () => mockQuery(input),
          catch: (e) => new DynamoError({ operation: "Query", cause: e }),
        }),
      transactWriteItems: (input) =>
        Effect.tryPromise({
          try: () => mockTransactWriteItems(input),
          catch: (e) => new DynamoError({ operation: "TransactWriteItems", cause: e }),
        }),
      batchWriteItem: (input) =>
        Effect.tryPromise({
          try: () => mockBatchWriteItem(input),
          catch: (e) => new DynamoError({ operation: "BatchWriteItem", cause: e }),
        }),
    })

    const PurgeTestLayer = Layer.merge(PurgeTestDynamoClient, TestTableConfig)

    const PurgeEntity = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "PurgeItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    beforeEach(() => {
      mockBatchWriteItem.mockReset()
    })

    it.effect("purge of an item sharing its partition removes only that item's rows (#133)", () =>
      Effect.gen(function* () {
        class Line extends Schema.Class<Line>("Line")({
          order: Schema.String,
          line: Schema.String,
          name: Schema.String,
        }) {}
        const Lines = withConfig(
          Entity.make({
            model: Line,
            entityType: "Line",
            primaryKey: {
              pk: { field: "pk", composite: ["order"] },
              sk: { field: "sk", composite: ["line"] },
            },
            versioned: { retain: true },
            softDelete: true,
          }),
        )
        const pk = "$myapp#v1#line#order_o1"
        const row = (sk: string, extra: Record<string, unknown> = {}) =>
          toAttributeMap({ pk, sk, __edd_e__: "Line", ...extra })
        mockQuery.mockResolvedValueOnce({
          Items: [
            row("$myapp#v1#line#line_a"),
            row("$myapp#v1#line#line_b"),
            row("$myapp#v1#line#v#line_a#0000001"),
            row("$myapp#v1#line#v#line_b#0000001"),
            row("$myapp#v1#line#deleted#line_a#2024-01-01T00:00:00.000Z"),
            // Written by an earlier release, without an item segment: the
            // composite it carries says whose it is.
            row("$myapp#v1#line#v#0000001", { line: "a" }),
            row("$myapp#v1#line#v#0000002", { line: "b" }),
          ],
        })
        mockBatchWriteItem.mockResolvedValue({})

        yield* Lines.purge({ order: "o1", line: "a" }).asEffect()

        const query = mockQuery.mock.calls[0]![0]
        expect(query.ProjectionExpression).toBe("#pk, #sk, #ent, #c0")
        expect(query.ExpressionAttributeNames["#c0"]).toBe("line")
        const deleted = mockBatchWriteItem.mock.calls.flatMap((call) =>
          call[0].RequestItems["test-table"].map((r: any) => r.DeleteRequest.Key.sk.S),
        )
        expect(deleted).toEqual([
          "$myapp#v1#line#line_a",
          "$myapp#v1#line#v#line_a#0000001",
          "$myapp#v1#line#deleted#line_a#2024-01-01T00:00:00.000Z",
          "$myapp#v1#line#v#0000001",
        ])
      }).pipe(Effect.provide(PurgeTestLayer)),
    )

    it.effect("purge deletes all items in partition via batchWriteItem", () =>
      Effect.gen(function* () {
        // Query returns main item + 2 version snapshots
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#purgeitem#i-1",
              sk: "$myapp#v1#purgeitem",
              __edd_e__: "PurgeItem",
            }),
            toAttributeMap({
              pk: "$myapp#v1#purgeitem#i-1",
              sk: "$myapp#v1#purgeitem#v#0000001",
              __edd_e__: "PurgeItem",
            }),
            toAttributeMap({
              pk: "$myapp#v1#purgeitem#i-1",
              sk: "$myapp#v1#purgeitem#v#0000002",
              __edd_e__: "PurgeItem",
            }),
          ],
          LastEvaluatedKey: undefined,
        })
        mockBatchWriteItem.mockResolvedValueOnce({})

        yield* PurgeEntity.purge({ itemId: "i-1" }).asEffect()

        expect(mockBatchWriteItem).toHaveBeenCalledOnce()
        const call = mockBatchWriteItem.mock.calls[0]![0]
        expect(call.RequestItems["test-table"]).toHaveLength(3)
      }).pipe(Effect.provide(PurgeTestLayer)),
    )

    describe("UnprocessedItems (retried with Batch.write's backoff)", () => {
      const partition = (count: number) =>
        Array.from({ length: count }, (_, i) =>
          toAttributeMap({
            pk: "$myapp#v1#purgeitem#i-1",
            sk: i === 0 ? "$myapp#v1#purgeitem" : `$myapp#v1#purgeitem#v#000000${i}`,
            __edd_e__: "PurgeItem",
          }),
        )
      const unprocessed = (items: ReadonlyArray<Record<string, unknown>>) => ({
        UnprocessedItems: {
          "test-table": items.map((item) => ({
            DeleteRequest: { Key: { pk: item.pk, sk: item.sk } },
          })),
        },
      })

      it.effect("an unprocessed delete is resent, alone, until it drains", () =>
        Effect.gen(function* () {
          const items = partition(3)
          mockQuery.mockResolvedValueOnce({ Items: items, LastEvaluatedKey: undefined })
          mockBatchWriteItem.mockResolvedValueOnce(unprocessed([items[2]!]))
          mockBatchWriteItem.mockResolvedValueOnce({})

          const fiber = yield* PurgeEntity.purge({ itemId: "i-1" })
            .asEffect()
            .pipe(Effect.provide(PurgeTestLayer), Effect.forkChild)
          yield* TestClock.adjust("1 seconds")
          yield* Fiber.join(fiber)

          expect(mockBatchWriteItem).toHaveBeenCalledTimes(2)
          const retried = mockBatchWriteItem.mock.calls[1]![0].RequestItems["test-table"]
          expect(retried).toEqual([
            { DeleteRequest: { Key: { pk: items[2]!.pk, sk: items[2]!.sk } } },
          ])
        }),
      )

      it.effect("never draining: fails after the retries, saying exactly what was deleted", () =>
        Effect.gen(function* () {
          const items = partition(3)
          mockQuery.mockResolvedValueOnce({ Items: items, LastEvaluatedKey: undefined })
          // The first request deletes one of three; the other two never drain.
          mockBatchWriteItem.mockResolvedValueOnce(unprocessed([items[1]!, items[2]!]))
          for (let i = 0; i < 10; i++) {
            mockBatchWriteItem.mockResolvedValueOnce(unprocessed([items[1]!, items[2]!]))
          }

          const fiber = yield* PurgeEntity.purge({ itemId: "i-1" })
            .asEffect()
            .pipe(Effect.provide(PurgeTestLayer), Effect.forkChild)
          yield* TestClock.adjust("60 seconds")
          const error = yield* Fiber.join(fiber).pipe(Effect.flip)

          expect(error._tag).toBe("DynamoError")
          expect((error as DynamoError).operation).toBe("BatchWriteItem")
          const text = String((error as DynamoError).cause)
          expect(text).toContain(
            "2 of the partition's 3 items were still unprocessed after 5 retries",
          )
          expect(text).toContain("the purge had already deleted 1 of the partition's 3 items")
          // The first request, then five retries.
          expect(mockBatchWriteItem).toHaveBeenCalledTimes(6)
        }),
      )
    })

    it.effect("purge handles soft-deleted item + versions", () =>
      Effect.gen(function* () {
        const PurgeSoftEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "PurgeSoft",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            softDelete: true,
          }),
        )

        // Query for all items in partition
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#purgesoft#i-1",
              sk: "$myapp#v1#purgesoft#deleted#2024-02-01T10:00:00Z",
              __edd_e__: "PurgeSoft",
            }),
          ],
          LastEvaluatedKey: undefined,
        })
        // getItem for main item (not found since soft-deleted)
        mockGetItem.mockResolvedValueOnce({ Item: undefined })
        // Query for soft-deleted item (for sentinel cleanup)
        mockQuery.mockResolvedValueOnce({
          Items: [],
          LastEvaluatedKey: undefined,
        })
        mockBatchWriteItem.mockResolvedValueOnce({})

        yield* PurgeSoftEntity.purge({ itemId: "i-1" }).asEffect()

        expect(mockBatchWriteItem).toHaveBeenCalledOnce()
      }).pipe(Effect.provide(PurgeTestLayer)),
    )

    it.effect("purge never deletes another entity's rows in the partition", () =>
      Effect.gen(function* () {
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#purgeitem#i-1",
              sk: "$myapp#v1#purgeitem",
              __edd_e__: "PurgeItem",
            }),
            toAttributeMap({
              pk: "$myapp#v1#purgeitem#i-1",
              sk: "$myapp#v1#other_1#lineid_a",
              __edd_e__: "Other",
            }),
          ],
        })
        mockBatchWriteItem.mockResolvedValueOnce({})
        yield* PurgeEntity.purge({ itemId: "i-1" }).asEffect()
        const keys = mockBatchWriteItem.mock.calls[0]![0].RequestItems["test-table"].map(
          (r: any) => r.DeleteRequest.Key.sk.S,
        )
        expect(keys).toEqual(["$myapp#v1#purgeitem"])
      }).pipe(Effect.provide(PurgeTestLayer)),
    )

    it.effect("purge simple case (no versions or sentinels)", () =>
      Effect.gen(function* () {
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#purgeitem#i-1",
              sk: "$myapp#v1#purgeitem",
              __edd_e__: "PurgeItem",
            }),
          ],
          LastEvaluatedKey: undefined,
        })
        mockBatchWriteItem.mockResolvedValueOnce({})

        yield* PurgeEntity.purge({ itemId: "i-1" }).asEffect()

        expect(mockBatchWriteItem).toHaveBeenCalledOnce()
        const call = mockBatchWriteItem.mock.calls[0]![0]
        expect(call.RequestItems["test-table"]).toHaveLength(1)
      }).pipe(Effect.provide(PurgeTestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // Renamed attributes on the soft-delete / restore / sentinel paths (#127)
  // ---------------------------------------------------------------------------

  /**
   * Rows come off the wire keyed by STORED attribute name; key composition and
   * unique-sentinel composition read DOMAIN field names. Every fixture below
   * pairs a `field:` rename with a lifecycle feature that reads a stored row
   * back — the combination the rest of the suite never exercised, which is why
   * #127 shipped: soft-delete reads and `restore` skipped `renameFromDynamo`
   * entirely, and four sentinel call sites read a renamed constraint field off
   * an attribute-keyed row (getting `undefined`, so the sparse rule silently
   * skipped the sentinel and orphaned it).
   */
  describe("renamed attributes — soft delete, restore, sentinels (#127)", () => {
    const mockBatchWriteItem = vi.fn()

    const RenamedTestDynamoClient = mockDynamoClientLayer({
      getItem: getItemThroughMock,
      query: queryThroughMock,
      deleteItem: (input) =>
        Effect.tryPromise({
          try: async () => (await mockDeleteItem(input)) ?? {},
          catch: (e) => new DynamoError({ operation: "DeleteItem", cause: e }),
        }),
      transactWriteItems: (input) =>
        Effect.tryPromise({
          try: () => mockTransactWriteItems(input),
          catch: (e) => new DynamoError({ operation: "TransactWriteItems", cause: e }),
        }),
      batchWriteItem: (input) =>
        Effect.tryPromise({
          try: () => mockBatchWriteItem(input),
          catch: (e) => new DynamoError({ operation: "BatchWriteItem", cause: e }),
        }),
    })

    const RenamedTestLayer = Layer.merge(RenamedTestDynamoClient, TestTableConfig)

    beforeEach(() => {
      mockBatchWriteItem.mockReset()
    })

    class RenamedWidget extends Schema.Class<RenamedWidget>("RenamedWidget")({
      id: Schema.String,
      name: Schema.String,
      channel: Schema.String,
    }) {}

    // --- Case A: the identifier itself is stored under another name ----------
    const RenamedIdSoft = withConfig(
      Entity.make({
        model: DynamoModel.configure(RenamedWidget, {
          id: { field: "widgetId", identifier: true },
        }),
        entityType: "RenamedIdSoft",
        softDelete: true,
        versioned: true,
        primaryKey: {
          pk: { field: "pk", composite: ["id"] },
          sk: { field: "sk", composite: [] },
        },
        indexes: {
          byChannel: {
            name: "gsi1",
            pk: { field: "gsi1pk", composite: ["channel"] },
            sk: { field: "gsi1sk", composite: ["id"] },
          },
        },
      }),
    )

    /** A tombstone as it is actually stored: `widgetId`, no GSI keys, deleted SK. */
    const renamedIdTombstone = () =>
      toAttributeMap({
        widgetId: "w-1",
        name: "Widget One",
        channel: "news",
        version: 1,
        deletedAt: "2026-02-01T10:00:00Z",
        pk: "$myapp#v1#renamedidsoft#id_w-1",
        sk: "$myapp#v1#renamedidsoft#deleted#2026-02-01T10:00:00Z",
        __edd_e__: "RenamedIdSoft",
      })

    it.effect("deleted.get decodes a tombstone whose identifier is renamed", () =>
      Effect.gen(function* () {
        mockQuery.mockResolvedValueOnce({ Items: [renamedIdTombstone()] })

        const result = yield* RenamedIdSoft.deleted.get({ id: "w-1" }).pipe(Entity.asRecord)

        expect(result.id).toBe("w-1")
        expect(result.name).toBe("Widget One")
        expect((result as any).widgetId).toBeUndefined()
        expect((result as any).deletedAt).toBe("2026-02-01T10:00:00Z")
      }).pipe(Effect.provide(RenamedTestLayer)),
    )

    it.effect("deleted.list decodes tombstones whose identifier is renamed", () =>
      Effect.gen(function* () {
        mockQuery.mockResolvedValueOnce({ Items: [renamedIdTombstone()] })

        const bound = yield* Entity.bind(RenamedIdSoft)
        const tombstones = yield* bound.deleted.list({ id: "w-1" }).collect()

        expect(tombstones).toHaveLength(1)
        expect(tombstones[0]!.id).toBe("w-1")
        expect((tombstones[0] as any).widgetId).toBeUndefined()
      }).pipe(Effect.provide(RenamedTestLayer)),
    )

    it.effect("restore recomposes every key from a renamed row and writes it back renamed", () =>
      Effect.gen(function* () {
        mockQuery.mockResolvedValueOnce({ Items: [renamedIdTombstone()] })
        mockTransactWriteItems.mockResolvedValueOnce({})

        const restored = yield* RenamedIdSoft.restore({ id: "w-1" }).pipe(Entity.asRecord)
        expect(restored.id).toBe("w-1")

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // Delete tombstone + Put restored item (retain is off, so no snapshot)
        expect(call.TransactItems).toHaveLength(2)
        const put = call.TransactItems[1].Put

        // The item written stays ATTRIBUTE-keyed — the domain view is a copy.
        expect(put.Item.widgetId.S).toBe("w-1")
        expect(put.Item.id).toBeUndefined()

        // Every key recomposed from the renamed row, primary and GSI alike.
        expect(put.Item.pk.S).toBe("$myapp#v1#renamedidsoft#id_w-1")
        expect(put.Item.sk.S).toBe("$myapp#v1#renamedidsoft")
        expect(put.Item.gsi1pk.S).toBe("$myapp#v1#renamedidsoft#channel_news")
        expect(put.Item.gsi1sk.S).toBe("$myapp#v1#renamedidsoft#id_w-1")

        // Tombstone markers gone, version bumped.
        expect(put.Item.deletedAt).toBeUndefined()
        expect(put.Item.version.N).toBe("2")
      }).pipe(Effect.provide(RenamedTestLayer)),
    )

    // --- Case B: the UNIQUE constraint field is stored under another name -----
    const uniqueModel = DynamoModel.configure(RenamedWidget, { name: { field: "widgetName" } })

    const RenamedUniqSoft = withConfig(
      Entity.make({
        model: uniqueModel,
        entityType: "RenamedUniqSoft",
        softDelete: true,
        unique: { name: ["name"] },
        primaryKey: {
          pk: { field: "pk", composite: ["id"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    const RenamedUniqHard = withConfig(
      Entity.make({
        model: uniqueModel,
        entityType: "RenamedUniqHard",
        unique: { name: ["name"] },
        primaryKey: {
          pk: { field: "pk", composite: ["id"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    /** The live row as stored: the constraint field sits under `widgetName`. */
    const renamedUniqueRow = (entityType: string) =>
      toAttributeMap({
        id: "u-1",
        widgetName: "Alpha",
        channel: "news",
        pk: `$myapp#v1#${entityType.toLowerCase()}#id_u-1`,
        sk: `$myapp#v1#${entityType.toLowerCase()}`,
        __edd_e__: entityType,
      })

    const sentinelKeyFor = (entityType: string) =>
      DynamoSchema.composeUniqueKey(AppSchema, entityType, "name", ["Alpha"])

    it.effect("soft delete releases the sentinel of a renamed unique field", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({ Item: renamedUniqueRow("RenamedUniqSoft") })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* RenamedUniqSoft.delete({ id: "u-1" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // Delete live row + Put tombstone + Delete sentinel
        expect(call.TransactItems).toHaveLength(3)
        const expected = sentinelKeyFor("RenamedUniqSoft")
        expect(call.TransactItems[2].Delete.Key.pk.S).toBe(expected.pk)
        expect(call.TransactItems[2].Delete.Key.sk.S).toBe(expected.sk)
      }).pipe(Effect.provide(RenamedTestLayer)),
    )

    it.effect("hard delete releases the sentinel of a renamed unique field", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({ Item: renamedUniqueRow("RenamedUniqHard") })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* RenamedUniqHard.delete({ id: "u-1" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // Delete live row + Delete sentinel
        expect(call.TransactItems).toHaveLength(2)
        const expected = sentinelKeyFor("RenamedUniqHard")
        expect(call.TransactItems[1].Delete.Key.pk.S).toBe(expected.pk)
        expect(call.TransactItems[1].Delete.Key.sk.S).toBe(expected.sk)
      }).pipe(Effect.provide(RenamedTestLayer)),
    )

    it.effect("purge enqueues the sentinel of a renamed unique field", () =>
      Effect.gen(function* () {
        // Partition scan: just the live row
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#renameduniqhard#id_u-1",
              sk: "$myapp#v1#renameduniqhard",
            }),
          ],
          LastEvaluatedKey: undefined,
        })
        mockGetItem.mockResolvedValueOnce({ Item: renamedUniqueRow("RenamedUniqHard") })
        mockTransactWriteItems.mockResolvedValueOnce({})
        mockBatchWriteItem.mockResolvedValueOnce({})

        yield* RenamedUniqHard.purge({ id: "u-1" }).asEffect()

        // Released with the live row, in `delete`'s guarded transaction, under the ownership
        // condition (#133, #132).
        const expected = sentinelKeyFor("RenamedUniqHard")
        const call = mockTransactWriteItems.mock.calls[0]![0]
        expect(call.TransactItems).toHaveLength(2)
        expect(call.TransactItems[0].Delete.Key.sk.S).toBe("$myapp#v1#renameduniqhard")
        expect(call.TransactItems[0].Delete.ConditionExpression).toContain("#dg")
        expect(call.TransactItems[1].Delete.Key.pk.S).toBe(expected.pk)
        expect(call.TransactItems[1].Delete.Key.sk.S).toBe(expected.sk)
        expect(call.TransactItems[1].Delete.ConditionExpression).toBe("#epk = :epk AND #esk = :esk")
        // Nothing released on its own, and the live row is not batch-deleted again.
        expect(mockDeleteItem).not.toHaveBeenCalled()
        expect(mockBatchWriteItem).not.toHaveBeenCalled()
      }).pipe(Effect.provide(RenamedTestLayer)),
    )

    it.effect("purge reaches the sentinel through the tombstone when the row is soft-deleted", () =>
      Effect.gen(function* () {
        // The other branch of the sentinel lookup: no live row, so the values
        // come off the tombstone — which is attribute-keyed just the same.
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#renameduniqsoft#id_u-9",
              sk: "$myapp#v1#renameduniqsoft#deleted#2026-02-01T10:00:00Z",
            }),
          ],
          LastEvaluatedKey: undefined,
        })
        mockGetItem.mockResolvedValueOnce({ Item: undefined })
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              id: "u-9",
              widgetName: "Alpha",
              channel: "news",
              deletedAt: "2026-02-01T10:00:00Z",
              pk: "$myapp#v1#renameduniqsoft#id_u-9",
              sk: "$myapp#v1#renameduniqsoft#deleted#2026-02-01T10:00:00Z",
              __edd_e__: "RenamedUniqSoft",
            }),
          ],
        })
        mockBatchWriteItem.mockResolvedValueOnce({})

        yield* RenamedUniqSoft.purge({ id: "u-9" }).asEffect()

        const expected = sentinelKeyFor("RenamedUniqSoft")
        const released = mockDeleteItem.mock.calls.map(([input]) => input)
        expect(released.map((d: any) => ({ pk: d.Key.pk.S, sk: d.Key.sk.S }))).toEqual([
          { pk: expected.pk, sk: expected.sk },
        ])
      }).pipe(Effect.provide(RenamedTestLayer)),
    )

    it.effect("update rotates the sentinel pair of a renamed unique field", () =>
      Effect.gen(function* () {
        // The rotation reads the OLD value off the stored row — attribute-keyed,
        // so a renamed constraint field used to need a bespoke fallback lookup.
        mockGetItem.mockResolvedValueOnce({ Item: renamedUniqueRow("RenamedUniqHard") })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* RenamedUniqHard.update({ id: "u-1" }).pipe(
          Entity.set({ name: "Beta" }),
          Entity.asModel,
        )

        const call = mockTransactWriteItems.mock.calls[0]![0]
        // Put entity + Delete old sentinel + Put new sentinel
        expect(call.TransactItems).toHaveLength(3)

        const oldKey = DynamoSchema.composeUniqueKey(AppSchema, "RenamedUniqHard", "name", [
          "Alpha",
        ])
        expect(call.TransactItems[1].Delete.Key.pk.S).toBe(oldKey.pk)
        expect(call.TransactItems[1].Delete.Key.sk.S).toBe(oldKey.sk)

        const newKey = DynamoSchema.composeUniqueKey(AppSchema, "RenamedUniqHard", "name", ["Beta"])
        expect(call.TransactItems[2].Put.Item.pk.S).toBe(newKey.pk)
        expect(call.TransactItems[2].Put.Item.sk.S).toBe(newKey.sk)
        expect(call.TransactItems[2].Put.Item.__edd_e__.S).toBe("RenamedUniqHard._unique.name")
        // The row itself keeps the stored attribute name.
        expect(updateSets(call.TransactItems[0].Update).widgetName!.S).toBe("Beta")
      }).pipe(Effect.provide(RenamedTestLayer)),
    )

    it.effect("restore re-establishes the sentinel of a renamed unique field", () =>
      Effect.gen(function* () {
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              id: "u-1",
              widgetName: "Alpha",
              channel: "news",
              deletedAt: "2026-02-01T10:00:00Z",
              pk: "$myapp#v1#renameduniqsoft#id_u-1",
              sk: "$myapp#v1#renameduniqsoft#deleted#2026-02-01T10:00:00Z",
              __edd_e__: "RenamedUniqSoft",
            }),
          ],
        })
        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* RenamedUniqSoft.restore({ id: "u-1" }).asEffect()

        const call = mockTransactWriteItems.mock.calls[0]![0]
        const sentinelPuts = (call.TransactItems as Array<any>).filter(
          (t) => t.Put?.Item?.__edd_e__?.S === "RenamedUniqSoft._unique.name",
        )
        expect(sentinelPuts).toHaveLength(1)
        const expected = sentinelKeyFor("RenamedUniqSoft")
        expect(sentinelPuts[0].Put.Item.pk.S).toBe(expected.pk)
        expect(sentinelPuts[0].Put.Item.sk.S).toBe(expected.sk)
      }).pipe(Effect.provide(RenamedTestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // Date-aware marshalling (DynamoEncoding integration)
  // ---------------------------------------------------------------------------

  describe("DynamoEncoding date-aware marshalling", () => {
    class Event extends Schema.Class<Event>("Event")({
      eventId: Schema.String,
      occurredAt: DynamoModel.DateString,
    }) {}

    class EventEpoch extends Schema.Class<EventEpoch>("EventEpoch")({
      eventId: Schema.String,
      occurredAt: DynamoModel.DateEpochSeconds,
    }) {}

    // Self schema + storedAs annotation drives the wire format. Transforms
    // paired with a different storage (e.g. DateString + DateEpochSeconds
    // override) are rejected at Entity.make() time.
    class EventStoredAsEpoch extends Schema.Class<EventStoredAsEpoch>("EventStoredAsEpoch")({
      eventId: Schema.String,
      occurredAt: Schema.DateTimeUtc.pipe(DynamoModel.storedAs(DynamoModel.DateEpochSeconds)),
    }) {}

    const EventEntity = withConfig(
      Entity.make({
        model: Event,
        entityType: "Event",
        primaryKey: {
          pk: { field: "pk", composite: ["eventId"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
      }),
    )

    const EventEpochEntity = withConfig(
      Entity.make({
        model: EventEpoch,
        entityType: "EventEpoch",
        primaryKey: {
          pk: { field: "pk", composite: ["eventId"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
      }),
    )

    const EventStoredAsEntity = withConfig(
      Entity.make({
        model: EventStoredAsEpoch,
        entityType: "EventStoredAs",
        primaryKey: {
          pk: { field: "pk", composite: ["eventId"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
      }),
    )

    it.effect("put: DateString field stored as ISO string in DynamoDB", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValue({})
        yield* EventEntity.put({
          eventId: "e-1",
          occurredAt: DateTime.makeUnsafe("2024-01-01T00:00:00.000Z"),
        }).asEffect()

        const call = mockPutItem.mock.calls[0]![0]
        // occurredAt should be stored as ISO string (S attribute)
        expect(call.Item.occurredAt).toEqual({ S: "2024-01-01T00:00:00.000Z" })
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("put: DateEpochSeconds field stored as number in DynamoDB", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValue({})
        yield* EventEpochEntity.put({
          eventId: "e-1",
          occurredAt: DateTime.makeUnsafe(1704067200000),
        }).asEffect()

        const call = mockPutItem.mock.calls[0]![0]
        // occurredAt should be stored as epoch seconds (N attribute)
        expect(call.Item.occurredAt).toEqual({ N: "1704067200" })
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("put: storedAs(DateEpochSeconds) overrides storage to epoch seconds", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValue({})
        yield* EventStoredAsEntity.put({
          eventId: "e-1",
          occurredAt: DateTime.makeUnsafe("2024-01-01T00:00:00.000Z"),
        }).asEffect()

        const call = mockPutItem.mock.calls[0]![0]
        // occurredAt should be stored as epoch seconds (N attribute) despite wire being ISO string
        expect(call.Item.occurredAt).toEqual({ N: "1704067200" })
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("get: DateString field decoded to DateTime.Utc from DynamoDB string", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValue({
          Item: toAttributeMap({
            pk: "$myapp#v1#event#e-1",
            sk: "$myapp#v1#event",
            eventId: "e-1",
            occurredAt: "2024-01-01T00:00:00.000Z",
            __edd_e__: "Event",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-01-01T00:00:00.000Z",
          }),
        })

        const result = yield* EventEntity.get({ eventId: "e-1" }).asEffect()
        expect(DateTime.isDateTime(result.occurredAt)).toBe(true)
        expect(DateTime.toEpochMillis(result.occurredAt)).toBe(1704067200000)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("get: DateEpochSeconds field decoded to DateTime.Utc from DynamoDB number", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValue({
          Item: toAttributeMap({
            pk: "$myapp#v1#eventepoch#e-1",
            sk: "$myapp#v1#eventepoch",
            eventId: "e-1",
            occurredAt: 1704067200,
            __edd_e__: "EventEpoch",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-01-01T00:00:00.000Z",
          }),
        })

        const result = yield* EventEpochEntity.get({ eventId: "e-1" }).asEffect()
        expect(DateTime.isDateTime(result.occurredAt)).toBe(true)
        expect(DateTime.toEpochMillis(result.occurredAt)).toBe(1704067200000)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("get: storedAs(DateEpochSeconds) reads epoch seconds and returns DateTime.Utc", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValue({
          Item: toAttributeMap({
            pk: "$myapp#v1#eventstoredas#e-1",
            sk: "$myapp#v1#eventstoredas",
            eventId: "e-1",
            occurredAt: 1704067200,
            __edd_e__: "EventStoredAs",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-01-01T00:00:00.000Z",
          }),
        })

        const result = yield* EventStoredAsEntity.get({ eventId: "e-1" }).asEffect()
        expect(DateTime.isDateTime(result.occurredAt)).toBe(true)
        expect(DateTime.toEpochMillis(result.occurredAt)).toBe(1704067200000)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("query: date fields correctly decoded from DynamoDB response", () =>
      Effect.gen(function* () {
        mockQuery.mockResolvedValue({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#eventepoch#e-1",
              sk: "$myapp#v1#eventepoch",
              eventId: "e-1",
              occurredAt: 1704067200,
              __edd_e__: "EventEpoch",
              createdAt: "2024-01-01T00:00:00.000Z",
              updatedAt: "2024-01-01T00:00:00.000Z",
            }),
          ],
        })

        // Need an entity with a GSI to test query
        const EventEpochWithGsi = withConfig(
          Entity.make({
            model: EventEpoch,
            entityType: "EventEpoch",
            primaryKey: {
              pk: { field: "pk", composite: ["eventId"] },
              sk: { field: "sk", composite: [] },
            },
            indexes: {
              byEvent: {
                name: "gsi1",
                pk: { field: "gsi1pk", composite: ["eventId"] },
                sk: { field: "gsi1sk", composite: [] },
              },
            },
            timestamps: true,
          }),
        )

        const results = yield* EventEpochWithGsi.query
          .byEvent({ eventId: "e-1" })
          .pipe(Query.collect)
        expect(results).toHaveLength(1)
        expect(DateTime.isDateTime(results[0]!.occurredAt)).toBe(true)
        expect(DateTime.toEpochMillis(results[0]!.occurredAt)).toBe(1704067200000)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update: date fields correctly round-trip through update path", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#eventepoch#e-1",
            sk: "$myapp#v1#eventepoch",
            eventId: "e-1",
            occurredAt: 1704153600,
            __edd_e__: "EventEpoch",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-01-02T00:00:00.000Z",
            version: 2,
          }),
        })

        const result = yield* EventEpochEntity.update({ eventId: "e-1" }).pipe(
          Entity.set({ occurredAt: DateTime.makeUnsafe(1704153600000) }),
          Entity.asModel,
        )
        expect(DateTime.isDateTime(result.occurredAt)).toBe(true)
        expect(DateTime.toEpochMillis(result.occurredAt)).toBe(1704153600000)
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // DynamoModel.configure — Entity integration
  // ---------------------------------------------------------------------------

  describe("ConfiguredModel", () => {
    // Pure domain model — no DynamoDB imports
    class Device extends Schema.Class<Device>("Device")({
      id: Schema.String,
      name: Schema.String,
      firmwareVersion: Schema.String,
    }) {}

    // ConfiguredModel with field renaming
    const DeviceModel = DynamoModel.configure(Device, {
      id: { field: "deviceId" },
      firmwareVersion: { field: "fw_ver" },
    })

    const DeviceEntity = withConfig(
      Entity.make({
        model: DeviceModel,
        entityType: "Device",
        primaryKey: {
          pk: { field: "pk", composite: ["id"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
      }),
    )

    it.effect("put: field renaming maps domain names to DynamoDB attribute names", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValue({})
        yield* DeviceEntity.put({ id: "d-1", name: "Sensor", firmwareVersion: "1.0.0" }).asEffect()
        const call = mockPutItem.mock.calls[0]![0]
        const item = call.Item
        // Domain "id" → DynamoDB "deviceId"
        expect(item.deviceId).toBeDefined()
        expect(item.id).toBeUndefined()
        // Domain "firmwareVersion" → DynamoDB "fw_ver"
        expect(item.fw_ver).toBeDefined()
        expect(item.firmwareVersion).toBeUndefined()
        // Non-renamed field stays the same
        expect(item.name).toBeDefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("get: DynamoDB attribute names mapped back to domain names", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValue({
          Item: toAttributeMap({
            pk: "$myapp#v1#device#d-1",
            sk: "$myapp#v1#device",
            deviceId: "d-1",
            name: "Sensor",
            fw_ver: "1.0.0",
            __edd_e__: "Device",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-01-01T00:00:00.000Z",
          }),
        })
        const result = yield* DeviceEntity.get({ id: "d-1" }).asEffect()
        // Should see domain names
        expect(result.id).toBe("d-1")
        expect(result.name).toBe("Sensor")
        expect(result.firmwareVersion).toBe("1.0.0")
      }).pipe(Effect.provide(TestLayer)),
    )

    // ConfiguredModel with storage override (no field rename).
    // Using self schemas (Schema.DateTimeUtc) so the storage override applies;
    // transforms paired with overrides are rejected at Entity.make() time.
    class Order extends Schema.Class<Order>("Order")({
      orderId: Schema.String,
      placedAt: Schema.DateTimeUtc,
      expiresAt: Schema.DateTimeUtc,
    }) {}

    const OrderModel = DynamoModel.configure(Order, {
      expiresAt: { storedAs: DynamoModel.DateEpochSeconds },
    })

    const OrderEntity = withConfig(
      Entity.make({
        model: OrderModel,
        entityType: "Order",
        primaryKey: {
          pk: { field: "pk", composite: ["orderId"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
      }),
    )

    it.effect("put: ConfiguredModel storage override stores epoch seconds", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValue({})
        yield* OrderEntity.put({
          orderId: "o-1",
          placedAt: DateTime.makeUnsafe("2024-01-01T00:00:00.000Z"),
          expiresAt: DateTime.makeUnsafe("2024-02-01T00:00:00.000Z"),
        }).asEffect()
        const call = mockPutItem.mock.calls[0]![0]
        const item = call.Item
        // placedAt has no storage override — stored as ISO string (default)
        expect(item.placedAt.S).toBe("2024-01-01T00:00:00.000Z")
        // expiresAt has storedAs(DateEpochSeconds) — stored as epoch seconds
        expect(item.expiresAt.N).toBe("1706745600")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("get: ConfiguredModel storage override decodes epoch seconds to DateTime", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValue({
          Item: toAttributeMap({
            pk: "$myapp#v1#order#o-1",
            sk: "$myapp#v1#order",
            orderId: "o-1",
            placedAt: "2024-01-01T00:00:00.000Z",
            expiresAt: 1706745600, // epoch seconds
            __edd_e__: "Order",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-01-01T00:00:00.000Z",
          }),
        })
        const result = yield* OrderEntity.get({ orderId: "o-1" }).asEffect()
        expect(DateTime.isDateTime(result.expiresAt)).toBe(true)
        expect(DateTime.toEpochMillis(result.expiresAt)).toBe(1706745600000)
      }).pipe(Effect.provide(TestLayer)),
    )

    // ConfiguredModel with both field rename + storage override
    const OrderModelFull = DynamoModel.configure(Order, {
      expiresAt: { field: "ttl", storedAs: DynamoModel.DateEpochSeconds },
    })

    const OrderFullEntity = withConfig(
      Entity.make({
        model: OrderModelFull,
        entityType: "OrderFull",
        primaryKey: {
          pk: { field: "pk", composite: ["orderId"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
      }),
    )

    it.effect("put: field rename + storage override compose correctly", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValue({})
        yield* OrderFullEntity.put({
          orderId: "o-1",
          placedAt: DateTime.makeUnsafe("2024-01-01T00:00:00.000Z"),
          expiresAt: DateTime.makeUnsafe("2024-02-01T00:00:00.000Z"),
        }).asEffect()
        const call = mockPutItem.mock.calls[0]![0]
        const item = call.Item
        // expiresAt → field: "ttl", storedAs: epoch seconds
        expect(item.ttl.N).toBe("1706745600")
        expect(item.expiresAt).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("get: field rename + storage override decodes correctly", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValue({
          Item: toAttributeMap({
            pk: "$myapp#v1#orderfull#o-1",
            sk: "$myapp#v1#orderfull",
            orderId: "o-1",
            placedAt: "2024-01-01T00:00:00.000Z",
            ttl: 1706745600, // epoch seconds, DynamoDB name "ttl"
            __edd_e__: "OrderFull",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-01-01T00:00:00.000Z",
          }),
        })
        const result = yield* OrderFullEntity.get({ orderId: "o-1" }).asEffect()
        // Domain name is "expiresAt", decoded from DynamoDB "ttl"
        expect(result.expiresAt).toBeDefined()
        expect(DateTime.isDateTime(result.expiresAt)).toBe(true)
        expect(DateTime.toEpochMillis(result.expiresAt)).toBe(1706745600000)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update: field rename applied in update expression", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#device#d-1",
            sk: "$myapp#v1#device",
            deviceId: "d-1",
            name: "Sensor",
            fw_ver: "2.0.0",
            __edd_e__: "Device",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-01-01T00:00:00.000Z",
          }),
        })
        yield* DeviceEntity.update({ id: "d-1" }).pipe(
          Entity.set({ firmwareVersion: "2.0.0" }),
          Entity.asModel,
        )
        const call = mockUpdateItem.mock.calls[0]![0]
        // The update expression should use the DynamoDB name "fw_ver", not "firmwareVersion"
        const names = call.ExpressionAttributeNames
        const dbNames = Object.values(names) as string[]
        expect(dbNames).toContain("fw_ver")
        expect(dbNames).not.toContain("firmwareVersion")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // Configurable system timestamps
  // ---------------------------------------------------------------------------

  describe("Configurable timestamps", () => {
    class Metric extends Schema.Class<Metric>("Metric")({
      metricId: Schema.String,
      value: Schema.Number,
    }) {}

    it.effect("timestamps with schema: updatedAt stored as epoch seconds", () =>
      Effect.gen(function* () {
        const MetricEntity = withConfig(
          Entity.make({
            model: Metric,
            entityType: "Metric",
            primaryKey: {
              pk: { field: "pk", composite: ["metricId"] },
              sk: { field: "sk", composite: [] },
            },
            timestamps: {
              created: DynamoModel.DateString,
              updated: {
                schema: DynamoModel.DateString.pipe(
                  DynamoModel.storedAs(DynamoModel.DateEpochSeconds),
                ),
              },
            },
          }),
        )

        yield* TestClock.adjust(Duration.millis(FROZEN_MS))
        mockPutItem.mockResolvedValue({})
        yield* MetricEntity.put({ metricId: "m-1", value: 42 }).asEffect()
        const call = mockPutItem.mock.calls[0]![0]
        const item = call.Item
        // createdAt: DynamoModel.DateString → stored as ISO string
        expect(item.createdAt.S).toBeDefined()
        expect(typeof item.createdAt.S).toBe("string")
        // updatedAt: storedAs(DateEpochSeconds) → stored as epoch seconds number.
        // Clock-backed timestamp is deterministic under TestClock → exact value.
        expect(item.updatedAt.N).toBeDefined()
        const epochVal = Number(item.updatedAt.N)
        expect(epochVal).toBe(FROZEN_SECONDS)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("timestamps with field rename: custom field names", () =>
      Effect.gen(function* () {
        const MetricEntity = withConfig(
          Entity.make({
            model: Metric,
            entityType: "Metric2",
            primaryKey: {
              pk: { field: "pk", composite: ["metricId"] },
              sk: { field: "sk", composite: [] },
            },
            timestamps: {
              created: "registeredAt",
              updated: "modifiedAt",
            },
          }),
        )

        mockPutItem.mockResolvedValue({})
        yield* MetricEntity.put({ metricId: "m-1", value: 42 }).asEffect()
        const call = mockPutItem.mock.calls[0]![0]
        const item = call.Item
        expect(item.registeredAt).toBeDefined()
        expect(item.modifiedAt).toBeDefined()
        expect(item.createdAt).toBeUndefined()
        expect(item.updatedAt).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("timestamps with { field, schema }: custom name + custom storage", () =>
      Effect.gen(function* () {
        const MetricEntity = withConfig(
          Entity.make({
            model: Metric,
            entityType: "Metric3",
            primaryKey: {
              pk: { field: "pk", composite: ["metricId"] },
              sk: { field: "sk", composite: [] },
            },
            timestamps: {
              updated: {
                field: "modifiedAt",
                schema: DynamoModel.DateEpochSeconds,
              },
            },
          }),
        )

        yield* TestClock.adjust(Duration.millis(FROZEN_MS))
        mockPutItem.mockResolvedValue({})
        yield* MetricEntity.put({ metricId: "m-1", value: 42 }).asEffect()
        const call = mockPutItem.mock.calls[0]![0]
        const item = call.Item
        // updatedAt uses custom name "modifiedAt" and epoch seconds — Clock-backed
        // timestamp is deterministic under TestClock → exact value.
        expect(item.modifiedAt.N).toBeDefined()
        expect(item.updatedAt).toBeUndefined()
        const epochVal = Number(item.modifiedAt.N)
        expect(epochVal).toBe(FROZEN_SECONDS)
      }).pipe(Effect.provide(TestLayer)),
    )

    // -----------------------------------------------------------------------
    // Bare-schema form + EDD-9044 (#97)
    // -----------------------------------------------------------------------

    it.effect("bare schema form: default field name, overridden storage", () =>
      Effect.gen(function* () {
        const MetricEntity = withConfig(
          Entity.make({
            model: Metric,
            entityType: "Metric",
            primaryKey: {
              pk: { field: "pk", composite: ["metricId"] },
              sk: { field: "sk", composite: [] },
            },
            // Schema-only override — the field name stays `updatedAt`.
            timestamps: { updated: DynamoModel.DateEpochMs },
          }),
        )

        yield* TestClock.adjust(Duration.millis(FROZEN_MS))
        mockPutItem.mockResolvedValue({})
        yield* MetricEntity.put({ metricId: "m-1", value: 42 }).asEffect()

        const item = mockPutItem.mock.calls[0]![0].Item
        expect(item.updatedAt.N).toBe(String(FROZEN_MS))
        // The object form enables both slots; an omitted `created` keeps the
        // default name and the default ISO-string storage.
        expect(item.createdAt.S).toBeDefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    // A `timestamps.schema` is read ONLY for its DynamoEncoding annotation — the
    // library generates the value, so an un-annotated schema cannot describe the
    // storage format. It used to be discarded silently, leaving an ISO string
    // where the caller asked for a number (#97).
    it("rejects a timestamps schema with no DynamoEncoding annotation", () => {
      const make = (timestamps: Parameters<typeof Entity.make>[0]["timestamps"]) => () =>
        Entity.make({
          model: Metric,
          entityType: "Metric",
          primaryKey: {
            pk: { field: "pk", composite: ["metricId"] },
            sk: { field: "sk", composite: [] },
          },
          timestamps,
        })

      // Object form, both slots.
      expect(make({ created: { field: "created", schema: Schema.Number } })).toThrow(/EDD-9044/)
      expect(make({ updated: { field: "updated", schema: Schema.Number } })).toThrow(/EDD-9044/)
      // Bare-schema form.
      expect(make({ updated: Schema.Number })).toThrow(/EDD-9044/)
      // An Effect date transform is still not a storage descriptor.
      expect(make({ updated: Schema.DateTimeUtcFromMillis })).toThrow(/EDD-9044/)
      // The message names the entity and the offending slot.
      expect(make({ updated: Schema.Number })).toThrow(/Entity "Metric".*timestamps\.updated/s)
      // Annotated schemas are accepted.
      expect(make({ updated: DynamoModel.DateEpochMs })).not.toThrow()
      expect(
        make({
          updated: DynamoModel.DateString.pipe(DynamoModel.storedAs(DynamoModel.DateEpochSeconds)),
        }),
      ).not.toThrow()
    })
  })

  // ---------------------------------------------------------------------------
  // Wave 4: patch, deleteIfExists, upsert, returnValues
  // ---------------------------------------------------------------------------

  describe("patch", () => {
    it.effect("succeeds when item exists", () =>
      Effect.gen(function* () {
        const UserEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "User",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            timestamps: true,
            versioned: true,
          }),
        )

        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#user#u-1",
            sk: "$myapp#v1#user",
            userId: "u-1",
            email: "new@test.com",
            displayName: "Updated",
            role: "admin",
            __edd_e__: "User",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-06-01T00:00:00.000Z",
            version: 2,
          }),
        })

        yield* UserEntity.patch({ userId: "u-1" }).pipe(
          Entity.set({ email: "new@test.com" }),
          Entity.asModel,
        )

        const call = mockUpdateItem.mock.calls[0]![0]
        // Should include attribute_exists condition for PK
        expect(call.ConditionExpression).toContain("attribute_exists")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("fails with ConditionalCheckFailed when item does not exist", () =>
      Effect.gen(function* () {
        const UserEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "User",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            timestamps: true,
            versioned: true,
          }),
        )

        const condError = new Error("ConditionalCheckFailedException")
        condError.name = "ConditionalCheckFailedException"
        mockUpdateItem.mockRejectedValue(condError)

        const result = yield* UserEntity.patch({ userId: "u-1" })
          .pipe(Entity.set({ email: "new@test.com" }))
          .asEffect()
          .pipe(Effect.flip)

        expect(result._tag).toBe("ConditionalCheckFailed")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("composes with set and other combinators", () =>
      Effect.gen(function* () {
        const UserEntity = withConfig(
          Entity.make({
            model: User,
            entityType: "User",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            timestamps: true,
            versioned: true,
          }),
        )

        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#user#u-1",
            sk: "$myapp#v1#user",
            userId: "u-1",
            email: "new@test.com",
            displayName: "Updated",
            role: "admin",
            __edd_e__: "User",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-06-01T00:00:00.000Z",
            version: 3,
          }),
        })

        yield* UserEntity.patch({ userId: "u-1" }).pipe(
          Entity.set({ email: "new@test.com" }),
          Entity.expectedVersion(2),
          Entity.asModel,
        )

        const call = mockUpdateItem.mock.calls[0]![0]
        // Should have both attribute_exists AND version condition
        expect(call.ConditionExpression).toContain("attribute_exists")
        expect(call.ConditionExpression).toContain("#condVer = :expectedVer")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  describe("delete return values and conditions (#133)", () => {
    const Plain = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    it.effect('returnValues("none") sends ReturnValues: "NONE", as it always did', () =>
      Effect.gen(function* () {
        mockDeleteItem.mockResolvedValue({})
        yield* Entity.returnValues(Plain.delete({ itemId: "i-1" }), "none").asEffect()
        expect(mockDeleteItem.mock.calls[0]![0].ReturnValues).toBe("NONE")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("a mode DeleteItem doesn't support is refused before sending", () =>
      Effect.gen(function* () {
        const error = yield* Entity.returnValues(Plain.delete({ itemId: "i-1" }), "allNew")
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ValidationError")
        expect(String((error as ValidationError).cause)).toContain('"none" and "allOld"')
        expect(mockDeleteItem).not.toHaveBeenCalled()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect(
      "an old image that won't decode is DeleteAppliedButUnreadable, with the raw item",
      () =>
        Effect.gen(function* () {
          mockDeleteItem.mockResolvedValue({
            Attributes: toAttributeMap({ pk: "p", sk: "s", itemId: "i-1", name: 42 }),
          })
          const error = yield* Entity.returnValues(Plain.delete({ itemId: "i-1" }), "allOld")
            .asEffect()
            .pipe(Effect.flip)
          expect(error._tag).toBe("DeleteAppliedButUnreadable")
          expect((error as any).item).toMatchObject({ itemId: "i-1", name: 42 })
        }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("a later .condition() replaces an earlier one; the op's own guard stays", () =>
      Effect.gen(function* () {
        mockDeleteItem.mockResolvedValue({})
        mockPutItem.mockResolvedValue({})
        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({ itemId: "i-1", name: "n" }),
        })
        const names = (input: any) => Object.values(input.ExpressionAttributeNames ?? {})
        yield* Plain.delete({ itemId: "i-1" })
          .pipe(Plain.condition({ itemId: "a" }), Plain.condition({ name: "b" }))
          .asEffect()
        expect(names(mockDeleteItem.mock.calls[0]![0])).toEqual(["name"])
        yield* Plain.deleteIfExists({ itemId: "i-1" })
          .pipe(Plain.condition({ itemId: "a" }), Plain.condition({ name: "b" }))
          .asEffect()
        const ifExists = mockDeleteItem.mock.calls[1]![0]
        expect(ifExists.ConditionExpression).toContain("attribute_exists")
        expect(names(ifExists)).not.toContain("itemId")
        expect(names(ifExists)).toContain("name")
        yield* Plain.put({ itemId: "i-1", name: "n" })
          .pipe(Plain.condition({ itemId: "a" }), Plain.condition({ name: "b" }))
          .asEffect()
        expect(names(mockPutItem.mock.calls[0]![0])).toEqual(["name"])
        yield* Plain.update({ itemId: "i-1" })
          .pipe(
            Entity.set({ name: "m" }),
            Plain.condition({ itemId: "a" }),
            Plain.condition({ name: "b" }),
          )
          .asEffect()
        const update = mockUpdateItem.mock.calls[0]![0]
        expect(update.ConditionExpression).not.toMatch(/#c\d+ = :c\d+ AND .*itemId/)
        expect(Object.values(update.ExpressionAttributeValues)).not.toContainEqual({ S: "a" })
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("an empty condition is no condition, on every op", () =>
      Effect.gen(function* () {
        mockDeleteItem.mockResolvedValue({})
        mockPutItem.mockResolvedValue({})
        mockGetItem.mockResolvedValue({
          Item: toAttributeMap({ pk: "p", sk: "s", itemId: "i-1", name: "n" }),
        })
        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({ itemId: "i-1", name: "n" }),
        })
        const noEmpty = (input: any) => expect(input.ConditionExpression ?? "").not.toContain("()")
        yield* Plain.delete({ itemId: "i-1" }).pipe(Plain.condition({})).asEffect()
        expect(mockDeleteItem.mock.calls[0]![0].ConditionExpression).toBeUndefined()
        yield* Plain.deleteIfExists({ itemId: "i-1" }).pipe(Plain.condition({})).asEffect()
        noEmpty(mockDeleteItem.mock.calls[1]![0])
        expect(mockDeleteItem.mock.calls[1]![0].ConditionExpression).toContain("attribute_exists")
        yield* Plain.put({ itemId: "i-1", name: "n" }).pipe(Plain.condition({})).asEffect()
        expect(mockPutItem.mock.calls[0]![0].ConditionExpression).toBeUndefined()
        yield* Plain.create({ itemId: "i-1", name: "n" }).pipe(Plain.condition({})).asEffect()
        noEmpty(mockPutItem.mock.calls[1]![0])
        yield* Plain.update({ itemId: "i-1" })
          .pipe(Entity.set({ name: "m" }), Plain.condition({}))
          .asEffect()
        noEmpty(mockUpdateItem.mock.calls[0]![0])
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("deleteIfExists(k).condition(x) asserts both", () =>
      Effect.gen(function* () {
        mockDeleteItem.mockResolvedValue({})
        yield* Plain.deleteIfExists({ itemId: "i-1" })
          .pipe(Plain.condition({ name: "n" }))
          .asEffect()
        const call = mockDeleteItem.mock.calls[0]![0]
        expect(call.ConditionExpression).toContain("attribute_exists")
        expect(call.ConditionExpression).toMatch(/ = /)
        expect(call.ConditionExpression).toContain(" AND ")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  describe("an op's own guard is structural (#133)", () => {
    const Plain = withConfig(
      Entity.make({
        model: SimpleItem,
        entityType: "SimpleItem",
        primaryKey: {
          pk: { field: "pk", composite: ["itemId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )
    const ccf = () =>
      Object.assign(new Error("conditional"), { name: "ConditionalCheckFailedException" })
    const notExists = "(attribute_not_exists(#e0)) AND (attribute_not_exists(#e1))"

    it.effect("create keeps its not-exists guard whatever .condition() is added", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValue({})
        const sent = () => mockPutItem.mock.calls.at(-1)![0]
        yield* Plain.create({ itemId: "i-1", name: "n" }).asEffect()
        expect(sent().ConditionExpression).toBe(notExists)
        yield* Plain.create({ itemId: "i-1", name: "n" }).pipe(Plain.condition({})).asEffect()
        expect(sent().ConditionExpression).toBe(notExists)
        expect(sent().ExpressionAttributeNames).toEqual({ "#e0": "pk", "#e1": "sk" })
        yield* Plain.create({ itemId: "i-1", name: "n" })
          .pipe(Plain.condition({ name: "a" }), Plain.condition({}))
          .asEffect()
        expect(sent().ConditionExpression).toBe(notExists)
        yield* Plain.create({ itemId: "i-1", name: "n" })
          .pipe(Plain.condition({ name: "b" }))
          .asEffect()
        expect(sent().ConditionExpression).toBe(`(${notExists}) AND (#e2 = :e3)`)
        expect(sent().ExpressionAttributeNames).toEqual({ "#e0": "pk", "#e1": "sk", "#e2": "name" })
        // An existing item: the guard fails it, whatever was added.
        mockPutItem.mockRejectedValueOnce(ccf())
        const error = yield* Plain.create({ itemId: "i-1", name: "n" })
          .pipe(Plain.condition({}))
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ConditionalCheckFailed")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("patch keeps its exists guard; a missing item is ConditionalCheckFailed", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({ itemId: "i-1", name: "m" }),
        })
        const sent = () => mockUpdateItem.mock.calls.at(-1)![0]
        for (const added of [{}, { name: "b" }]) {
          yield* Plain.patch({ itemId: "i-1" })
            .pipe(Entity.set({ name: "m" }), Plain.condition({ name: "a" }), Plain.condition(added))
            .asEffect()
          const names = sent().ExpressionAttributeNames as Record<string, string>
          const pk = Object.keys(names).find((k) => names[k] === "pk" && k.startsWith("#e"))
          expect(pk).toBeDefined()
          expect(sent().ConditionExpression).toContain(`attribute_exists(${pk})`)
          expect(Object.values(sent().ExpressionAttributeValues ?? {})).not.toContainEqual({
            S: "a",
          })
        }
        // S1: no item → ConditionalCheckFailed, not OptimisticLockError(-1, -1).
        for (const added of [{}, { name: "b" }]) {
          mockUpdateItem.mockRejectedValueOnce(ccf())
          const error = yield* Plain.patch({ itemId: "i-1" })
            .pipe(Entity.set({ name: "m" }), Plain.condition(added))
            .asEffect()
            .pipe(Effect.flip)
          expect(error._tag).toBe("ConditionalCheckFailed")
        }
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("expectedVersion on an unversioned entity is refused, not ignored (#134)", () =>
      Effect.gen(function* () {
        for (const op of [
          Plain.update({ itemId: "i-1" }).pipe(
            Entity.set({ name: "m" }),
            Entity.expectedVersion(3),
          ),
          Plain.patch({ itemId: "i-1" }).pipe(Entity.set({ name: "m" }), Entity.expectedVersion(0)),
        ]) {
          const error = yield* op.asEffect().pipe(Effect.flip)
          expect(error._tag).toBe("ValidationError")
        }
        expect(mockUpdateItem).not.toHaveBeenCalled()
        expect(mockGetItem).not.toHaveBeenCalled()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("an unversioned patch sends one exists clause (#134)", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({ itemId: "i-1", name: "m" }),
        })
        yield* Plain.patch({ itemId: "i-1" })
          .pipe(Entity.set({ name: "m" }))
          .asEffect()
        const plain = mockUpdateItem.mock.calls[0]![0]
        expect(plain.ConditionExpression).toBe("attribute_exists(#exists)")
        expect(plain.ExpressionAttributeNames["#exists"]).toBe("pk")
        yield* Plain.patch({ itemId: "i-1" })
          .pipe(Entity.set({ name: "m" }), Plain.condition({ name: "b" }))
          .asEffect()
        const conditioned = mockUpdateItem.mock.calls[1]![0]
        expect(conditioned.ConditionExpression).toBe("(#e0 = :e1) AND attribute_exists(#exists)")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("deleteIfExists keeps its guard through returnValues (#134)", () =>
      Effect.gen(function* () {
        mockDeleteItem.mockRejectedValue(ccf())
        const unbound = Entity.returnValues(Plain.deleteIfExists({ itemId: "i-1" }), "allOld")
        expect((unbound as unknown as { readonly _mustExist: boolean })._mustExist).toBe(true)
        const error = yield* unbound.asEffect().pipe(Effect.flip)
        expect(error._tag).toBe("ConditionalCheckFailed")
        const piped = yield* Plain.deleteIfExists({ itemId: "i-1" })
          .pipe(Plain.condition({ name: "n" }), Entity.returnValues("allOld"))
          .asEffect()
          .pipe(Effect.flip)
        expect(piped._tag).toBe("ConditionalCheckFailed")
        for (const call of mockDeleteItem.mock.calls) {
          expect(call[0].ConditionExpression).toContain("attribute_exists(#e0)")
          expect(call[0].ReturnValues).toBe("ALL_OLD")
        }
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("deleteIfExists(k).condition(x).condition({}) asserts existence only", () =>
      Effect.gen(function* () {
        mockDeleteItem.mockResolvedValue({})
        yield* Plain.deleteIfExists({ itemId: "i-1" })
          .pipe(Plain.condition({ name: "x" }), Plain.condition({}))
          .asEffect()
        const call = mockDeleteItem.mock.calls[0]![0]
        expect(call.ConditionExpression).toBe("attribute_exists(#e0)")
        expect(call.ExpressionAttributeNames).toEqual({ "#e0": "pk" })
        expect(call.ExpressionAttributeValues).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it("the combinator is the one place an empty condition becomes none", () => {
      const ops = createConditionOps<{ name: string }>()
      const pb = createPathBuilder<{ name: string }>()
      const op = Plain.put({ itemId: "i-1", name: "n" })
      const conditionOf = (cond: Record<string, unknown> | (() => Expr)) =>
        (
          op.pipe(
            Plain.condition({ name: "a" }),
            typeof cond === "function" ? Plain.condition(cond) : Plain.condition(cond),
          ) as unknown as { readonly _condition: unknown }
        )._condition
      expect(conditionOf({})).toBeUndefined()
      expect(conditionOf(() => ops.and())).toBeUndefined()
      expect(conditionOf(() => ops.and(ops.and(), ops.and()))).toBeUndefined()
      // Kept — and refused when it runs.
      expect(conditionOf(() => ops.or())).toMatchObject({ _tag: "or", exprs: [] })
      expect(conditionOf(() => ops.not(ops.and()))).toMatchObject({ _tag: "not" })
      const kept = ops.and(ops.eq(pb.name, "b"), ops.and())
      expect(conditionOf(() => kept)).toBe(kept)
      const del = Plain.deleteIfExists({ itemId: "i-1" }).pipe(Plain.condition({})) as any
      expect(del._condition).toBeUndefined()
      expect(del._mustExist).toBe(true)
    })

    it.effect("an empty part under or or not in a condition is refused unsent, on every op", () =>
      Effect.gen(function* () {
        const ops = createConditionOps<{ name: string }>()
        const pb = createPathBuilder<{ name: string }>()
        const refused = [
          ops.or(ops.eq(pb.name, "a"), ops.and()),
          ops.not(ops.and()),
          ops.or(),
          ops.and(ops.eq(pb.name, "a"), ops.or(ops.and(ops.and()))),
        ]
        for (const expr of refused) {
          const cond = () => expr
          const runs = [
            Plain.put({ itemId: "i-1", name: "n" }).pipe(Plain.condition(cond)).asEffect(),
            Plain.create({ itemId: "i-1", name: "n" }).pipe(Plain.condition(cond)).asEffect(),
            Plain.update({ itemId: "i-1" })
              .pipe(Entity.set({ name: "m" }), Plain.condition(cond))
              .asEffect(),
            Plain.patch({ itemId: "i-1" })
              .pipe(Entity.set({ name: "m" }), Plain.condition(cond))
              .asEffect(),
            Plain.delete({ itemId: "i-1" }).pipe(Plain.condition(cond)).asEffect(),
            Plain.deleteIfExists({ itemId: "i-1" }).pipe(Plain.condition(cond)).asEffect(),
          ]
          for (const run of runs) {
            const error = yield* Effect.flip(
              run as unknown as Effect.Effect<unknown, { readonly _tag: string }>,
            )
            expect(error._tag).toBe("ValidationError")
          }
        }
        expect(mockPutItem).not.toHaveBeenCalled()
        expect(mockUpdateItem).not.toHaveBeenCalled()
        expect(mockDeleteItem).not.toHaveBeenCalled()
        expect(mockGetItem).not.toHaveBeenCalled()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("an isIn() with no values is sent, and DynamoDB's rejection named (#144)", () =>
      Effect.gen(function* () {
        const ops = createConditionOps<{ name: string }>()
        const pb = createPathBuilder<{ name: string }>()
        const cond = () => ops.isIn(pb.name, [])
        const rejection = awsValidationException(ddbEmptyIn("Condition"))
        mockPutItem.mockRejectedValueOnce(rejection)
        const error = yield* Plain.put({ itemId: "i-1", name: "n" })
          .pipe(Plain.condition(cond))
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ValidationError")
        const text = String((error as ValidationError).cause)
        expect(text).toContain('isIn() on "name" in its condition has no values')
        expect(text).toContain("Nothing was written.")
        expect(mockPutItem.mock.calls[0]![0].ConditionExpression).toContain("IN ()")
        mockDeleteItem.mockRejectedValueOnce(rejection)
        const deleted = yield* Plain.delete({ itemId: "i-1" })
          .pipe(Plain.condition(cond))
          .asEffect()
          .pipe(Effect.flip)
        expect(deleted._tag).toBe("ValidationError")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  describe("deleteIfExists", () => {
    it.effect("succeeds when item exists", () =>
      Effect.gen(function* () {
        const ItemEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SimpleItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
          }),
        )

        mockDeleteItem.mockResolvedValue({})

        yield* ItemEntity.deleteIfExists({ itemId: "i-1" }).asEffect()

        const call = mockDeleteItem.mock.calls[0]![0]
        // Should include attribute_exists condition for PK
        expect(call.ConditionExpression).toContain("attribute_exists")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("fails with ConditionalCheckFailed when item does not exist", () =>
      Effect.gen(function* () {
        const ItemEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SimpleItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
          }),
        )

        const condError = new Error("ConditionalCheckFailedException")
        condError.name = "ConditionalCheckFailedException"
        mockDeleteItem.mockRejectedValue(condError)

        const result = yield* ItemEntity.deleteIfExists({ itemId: "i-1" })
          .asEffect()
          .pipe(Effect.flip)

        expect(result._tag).toBe("ConditionalCheckFailed")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  describe("upsert", () => {
    it.effect("creates a new item with if_not_exists for immutable fields and createdAt", () =>
      Effect.gen(function* () {
        const UserEntity = withConfig(
          Entity.make({
            model: UserWithImmutableModel,
            entityType: "UserImm",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            timestamps: true,
            versioned: true,
          }),
        )

        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#userimm#u-1",
            sk: "$myapp#v1#userimm",
            userId: "u-1",
            email: "test@test.com",
            displayName: "Test",
            createdBy: "admin",
            __edd_e__: "UserImm",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-01-01T00:00:00.000Z",
            version: 1,
          }),
        })

        yield* UserEntity.upsert({
          userId: "u-1",
          email: "test@test.com",
          displayName: "Test" as any,
          createdBy: "admin",
        }).asEffect()

        const call = mockUpdateItem.mock.calls[0]![0]
        const updateExpr = call.UpdateExpression as string

        // Immutable field (createdBy) should use if_not_exists
        expect(updateExpr).toContain("if_not_exists")

        // createdAt should use if_not_exists
        // email should NOT use if_not_exists (mutable)
        // version should use if_not_exists pattern
        expect(updateExpr).toMatch(/if_not_exists/)

        // Should use UpdateItem, not PutItem
        expect(mockPutItem).not.toHaveBeenCalled()
        expect(mockUpdateItem).toHaveBeenCalledTimes(1)

        // ReturnValues should be ALL_NEW
        expect(call.ReturnValues).toBe("ALL_NEW")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("includes entity type discriminator in expression", () =>
      Effect.gen(function* () {
        const ItemEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SimpleItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            timestamps: true,
          }),
        )

        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            itemId: "i-1",
            name: "Test",
            __edd_e__: "SimpleItem",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-01-01T00:00:00.000Z",
          }),
        })

        yield* ItemEntity.upsert({ itemId: "i-1", name: "Test" }).asEffect()

        const call = mockUpdateItem.mock.calls[0]![0]
        // __edd_e__ should be in the expression values
        const values = call.ExpressionAttributeValues
        const hasEntityType = Object.values(values).some((v: any) => v.S === "SimpleItem")
        expect(hasEntityType).toBe(true)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("version uses if_not_exists(version, 0) + 1 pattern", () =>
      Effect.gen(function* () {
        const ItemEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SimpleItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: true,
          }),
        )

        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            itemId: "i-1",
            name: "Test",
            __edd_e__: "SimpleItem",
            version: 1,
          }),
        })

        yield* ItemEntity.upsert({ itemId: "i-1", name: "Test" }).asEffect()

        const call = mockUpdateItem.mock.calls[0]![0]
        const updateExpr = call.UpdateExpression as string
        // Should have if_not_exists for version with + :vinc
        expect(updateExpr).toMatch(/if_not_exists\(.+, .+\) \+ :vinc/)
        // Never versions an item whose version was removed (token, no version).
        expect(call.ConditionExpression).toBe(
          "(attribute_exists(#intVer) OR attribute_not_exists(#intInc))",
        )
        expect(call.ExpressionAttributeNames["#intInc"]).toBe("__edd_i__")
        expect(call.ReturnValuesOnConditionCheckFailure).toBe("ALL_OLD")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("an unversioned upsert sends no condition and no ALL_OLD", () =>
      Effect.gen(function* () {
        const ItemEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SimpleItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
          }),
        )

        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            itemId: "i-1",
            name: "Test",
            __edd_e__: "SimpleItem",
          }),
        })

        yield* ItemEntity.upsert({ itemId: "i-1", name: "Test" }).asEffect()

        const call = mockUpdateItem.mock.calls[0]![0]
        expect(call.ConditionExpression).toBeUndefined()
        expect(call.ReturnValuesOnConditionCheckFailure).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("a versioned upsert of an item whose version was removed is refused", () =>
      Effect.gen(function* () {
        const ItemEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SimpleItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            versioned: true,
          }),
        )

        mockUpdateItem.mockRejectedValue(
          Object.assign(new Error("The conditional request failed"), {
            name: "ConditionalCheckFailedException",
            Item: toAttributeMap({ itemId: "i-1", name: "Old", __edd_i__: "token" }),
          }),
        )

        const error = yield* ItemEntity.upsert({ itemId: "i-1", name: "Test" })
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ValidationError")
        expect(String((error as ValidationError).cause)).toContain("incarnation token")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  describe("returnValues", () => {
    it.effect("update with returnValues: none", () =>
      Effect.gen(function* () {
        const ItemEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SimpleItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
          }),
        )

        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            itemId: "i-1",
            name: "Updated",
            __edd_e__: "SimpleItem",
          }),
        })

        yield* ItemEntity.update({ itemId: "i-1" }).pipe(
          Entity.set({ name: "Updated" }),
          Entity.returnValues("none"),
          Entity.asModel,
        )

        const call = mockUpdateItem.mock.calls[0]![0]
        expect(call.ReturnValues).toBe("NONE")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update with returnValues: updatedOld", () =>
      Effect.gen(function* () {
        const ItemEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SimpleItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
          }),
        )

        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            itemId: "i-1",
            name: "Old",
            __edd_e__: "SimpleItem",
          }),
        })

        const old = yield* ItemEntity.update({ itemId: "i-1" }).pipe(
          Entity.set({ name: "Updated" }),
          Entity.returnValues("updatedOld"),
          Entity.asModel,
        )

        // The whole old item is asked for and projected onto the attributes
        // the update writes, so each decodes in full (#133).
        const call = mockUpdateItem.mock.calls[0]![0]
        expect(call.ReturnValues).toBe("ALL_OLD")
        expect(old).toEqual({ name: "Old" })
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("default update returnValues is ALL_NEW", () =>
      Effect.gen(function* () {
        const ItemEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SimpleItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
          }),
        )

        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#simpleitem#i-1",
            sk: "$myapp#v1#simpleitem",
            itemId: "i-1",
            name: "Updated",
            __edd_e__: "SimpleItem",
          }),
        })

        yield* ItemEntity.update({ itemId: "i-1" }).pipe(
          Entity.set({ name: "Updated" }),
          Entity.asModel,
        )

        const call = mockUpdateItem.mock.calls[0]![0]
        expect(call.ReturnValues).toBe("ALL_NEW")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("delete with returnValues: allOld", () =>
      Effect.gen(function* () {
        const ItemEntity = withConfig(
          Entity.make({
            model: SimpleItem,
            entityType: "SimpleItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
          }),
        )

        mockDeleteItem.mockResolvedValue({})

        yield* ItemEntity.delete({ itemId: "i-1" }).pipe(Entity.returnValues("allOld")).asEffect()

        const call = mockDeleteItem.mock.calls[0]![0]
        expect(call.ReturnValues).toBe("ALL_OLD")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // Wave 5: DynamoModel.Hidden integration
  // ---------------------------------------------------------------------------

  describe("Hidden fields", () => {
    class ItemWithHidden extends Schema.Class<ItemWithHidden>("ItemWithHidden")({
      itemId: Schema.String,
      name: Schema.String,
      internalScore: Schema.Number.pipe(DynamoModel.Hidden),
    }) {}

    it.effect("hidden fields are stripped from model decode (yield*)", () =>
      Effect.gen(function* () {
        const HiddenEntity = withConfig(
          Entity.make({
            model: ItemWithHidden,
            entityType: "HiddenItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
          }),
        )

        mockGetItem.mockResolvedValue({
          Item: toAttributeMap({
            pk: "$myapp#v1#hiddenitem#i-1",
            sk: "$myapp#v1#hiddenitem",
            itemId: "i-1",
            name: "Test",
            internalScore: 42,
            __edd_e__: "HiddenItem",
          }),
        })

        const result = yield* HiddenEntity.get({ itemId: "i-1" }).asEffect()
        // Hidden field should not be present in model decode
        expect((result as any).internalScore).toBeUndefined()
        expect(result.name).toBe("Test")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("hidden fields are stripped from asRecord", () =>
      Effect.gen(function* () {
        const HiddenEntity = withConfig(
          Entity.make({
            model: ItemWithHidden,
            entityType: "HiddenItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
            timestamps: true,
          }),
        )

        mockGetItem.mockResolvedValue({
          Item: toAttributeMap({
            pk: "$myapp#v1#hiddenitem#i-1",
            sk: "$myapp#v1#hiddenitem",
            itemId: "i-1",
            name: "Test",
            internalScore: 42,
            __edd_e__: "HiddenItem",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-01-01T00:00:00.000Z",
          }),
        })

        const result = yield* HiddenEntity.get({ itemId: "i-1" }).pipe(Entity.asRecord)
        expect((result as any).internalScore).toBeUndefined()
        expect(result.name).toBe("Test")
        // System fields should still be present
        expect((result as any).createdAt).toBeDefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("hidden fields are visible in asItem", () =>
      Effect.gen(function* () {
        const HiddenEntity = withConfig(
          Entity.make({
            model: ItemWithHidden,
            entityType: "HiddenItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
          }),
        )

        mockGetItem.mockResolvedValue({
          Item: toAttributeMap({
            pk: "$myapp#v1#hiddenitem#i-1",
            sk: "$myapp#v1#hiddenitem",
            itemId: "i-1",
            name: "Test",
            internalScore: 42,
            __edd_e__: "HiddenItem",
          }),
        })

        const result = yield* HiddenEntity.get({ itemId: "i-1" }).pipe(Entity.asItem)
        // Hidden field should be visible in item mode
        expect((result as any).internalScore).toBe(42)
        expect((result as any).__edd_e__).toBe("HiddenItem")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("hidden fields are stored in DynamoDB", () =>
      Effect.gen(function* () {
        const HiddenEntity = withConfig(
          Entity.make({
            model: ItemWithHidden,
            entityType: "HiddenItem",
            primaryKey: {
              pk: { field: "pk", composite: ["itemId"] },
              sk: { field: "sk", composite: [] },
            },
          }),
        )

        mockPutItem.mockResolvedValue({})

        yield* HiddenEntity.put({ itemId: "i-1", name: "Test", internalScore: 42 }).asEffect()

        const call = mockPutItem.mock.calls[0]![0]
        const item = call.Item
        // Hidden field should still be stored in DynamoDB
        expect(item.internalScore.N).toBe("42")
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // Ref field handling
  // ---------------------------------------------------------------------------

  describe("ref field handling", () => {
    // --- Ref test models ---
    class Team extends Schema.Class<Team>("Team")({
      id: Schema.String.pipe(DynamoModel.identifier),
      name: Schema.String,
      country: Schema.String,
    }) {}

    class Player extends Schema.Class<Player>("Player")({
      id: Schema.String.pipe(DynamoModel.identifier),
      displayName: Schema.String,
    }) {}

    class TeamPlayerSelection extends Schema.Class<TeamPlayerSelection>("TeamPlayerSelection")({
      selectionId: Schema.String,
      team: Team.pipe(DynamoModel.ref),
      player: Player.pipe(DynamoModel.ref),
      role: Schema.String,
    }) {}

    const TeamEntity = withConfig(
      Entity.make({
        model: Team,
        entityType: "Team",
        primaryKey: {
          pk: { field: "pk", composite: ["id"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    const PlayerEntity = withConfig(
      Entity.make({
        model: Player,
        entityType: "Player",
        primaryKey: {
          pk: { field: "pk", composite: ["id"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    const SelectionEntity = withConfig(
      Entity.make({
        model: TeamPlayerSelection,
        entityType: "TeamPlayerSelection",
        primaryKey: {
          pk: { field: "pk", composite: ["selectionId"] },
          sk: { field: "sk", composite: [] },
        },
        refs: {
          team: { entity: TeamEntity },
          player: { entity: PlayerEntity },
        },
      }),
    )

    it("validates ref annotation at make() time", () => {
      class BadModel extends Schema.Class<BadModel>("BadModel")({
        id: Schema.String,
        team: Team, // NOT annotated with ref
      }) {}

      expect(() =>
        withConfig(
          Entity.make({
            model: BadModel,
            entityType: "BadModel",
            primaryKey: {
              pk: { field: "pk", composite: ["id"] },
              sk: { field: "sk", composite: [] },
            },
            refs: { team: { entity: TeamEntity } } as any,
          }),
        ),
      ).toThrow("does not have the DynamoModel.ref annotation")
    })

    it("validates identifier annotation on ref entity at make() time", () => {
      class NoIdEntity extends Schema.Class<NoIdEntity>("NoIdEntity")({
        code: Schema.String, // no identifier annotation
        name: Schema.String,
      }) {}

      const NoIdEntityDef = withConfig(
        Entity.make({
          model: NoIdEntity,
          entityType: "NoIdEntity",
          primaryKey: {
            pk: { field: "pk", composite: ["code"] },
            sk: { field: "sk", composite: [] },
          },
        }),
      )

      class RefModel extends Schema.Class<RefModel>("RefModel")({
        id: Schema.String,
        ref: NoIdEntity.pipe(DynamoModel.ref),
      }) {}

      expect(() =>
        withConfig(
          Entity.make({
            model: RefModel,
            entityType: "RefModel",
            primaryKey: {
              pk: { field: "pk", composite: ["id"] },
              sk: { field: "sk", composite: [] },
            },
            refs: { ref: { entity: NoIdEntityDef } } as any,
          }),
        ),
      ).toThrow("has no identifier field")
    })

    it.effect("put with ref IDs triggers hydration and stores embedded data", () =>
      Effect.gen(function* () {
        // Mock getItem to return Team and Player data
        mockGetItem.mockImplementation((input: any) => {
          const pkValue = input.Key.pk.S as string
          if (pkValue.includes("#team#")) {
            return Promise.resolve({
              Item: toAttributeMap({
                pk: pkValue,
                sk: "$myapp#v1#Team",
                id: "team-1",
                name: "Australia",
                country: "AU",
                __edd_e__: "Team",
              }),
            })
          }
          if (pkValue.includes("#player#")) {
            return Promise.resolve({
              Item: toAttributeMap({
                pk: pkValue,
                sk: "$myapp#v1#Player",
                id: "player-1",
                displayName: "Steve Smith",
                __edd_e__: "Player",
              }),
            })
          }
          return Promise.resolve({})
        })
        mockPutItem.mockResolvedValue({})

        yield* SelectionEntity.put({
          selectionId: "sel-1",
          teamId: "team-1",
          playerId: "player-1",
          role: "Batter",
        }).asEffect()

        // Verify getItem was called for both refs
        expect(mockGetItem).toHaveBeenCalledTimes(2)

        // Verify the put call has embedded domain data, not IDs
        const putCall = mockPutItem.mock.calls[0]![0]
        const item = putCall.Item

        // team should be an embedded map, not teamId
        expect(item.team).toBeDefined()
        expect(item.team.M).toBeDefined()
        expect(item.team.M.id.S).toBe("team-1")
        expect(item.team.M.name.S).toBe("Australia")
        expect(item.team.M.country.S).toBe("AU")

        // player should be an embedded map
        expect(item.player).toBeDefined()
        expect(item.player.M).toBeDefined()
        expect(item.player.M.id.S).toBe("player-1")
        expect(item.player.M.displayName.S).toBe("Steve Smith")

        // teamId and playerId should NOT be in the stored item
        expect(item.teamId).toBeUndefined()
        expect(item.playerId).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("get returns full domain objects with hydrated refs", () =>
      Effect.gen(function* () {
        // Mock getItem to return an item with embedded ref data
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            pk: "$myapp#v1#TeamPlayerSelection#sel-1",
            sk: "$myapp#v1#TeamPlayerSelection",
            selectionId: "sel-1",
            team: { id: "team-1", name: "Australia", country: "AU" },
            player: { id: "player-1", displayName: "Steve Smith" },
            role: "Batter",
            __edd_e__: "TeamPlayerSelection",
          }),
        })

        const result = yield* SelectionEntity.get({ selectionId: "sel-1" }).asEffect()

        expect(result.selectionId).toBe("sel-1")
        expect(result.role).toBe("Batter")
        // Ref fields should be decoded as full domain objects
        expect(result.team.id).toBe("team-1")
        expect(result.team.name).toBe("Australia")
        expect(result.team.country).toBe("AU")
        expect(result.player.id).toBe("player-1")
        expect(result.player.displayName).toBe("Steve Smith")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("RefNotFound when ref ID doesn't resolve", () =>
      Effect.gen(function* () {
        // Mock getItem to return empty (not found)
        mockGetItem.mockResolvedValue({})

        const result = yield* SelectionEntity.put({
          selectionId: "sel-1",
          teamId: "nonexistent-team",
          playerId: "player-1",
          role: "Batter",
        }).pipe(Entity.asModel, Effect.flip)

        expect(result._tag).toBe("RefNotFound")
        if (result._tag === "RefNotFound") {
          expect(result.entity).toBe("TeamPlayerSelection")
          expect(result.field).toBe("team")
          expect(result.refEntity).toBe("Team")
          expect(result.refId).toBe("nonexistent-team")
        }
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("embedded ref data is domain-only (no system fields)", () =>
      Effect.gen(function* () {
        // Create a Team entity with timestamps to verify they're excluded from embedded data
        const TeamWithTimestamps = withConfig(
          Entity.make({
            model: Team,
            entityType: "TeamTS",
            primaryKey: {
              pk: { field: "pk", composite: ["id"] },
              sk: { field: "sk", composite: [] },
            },
            timestamps: true,
          }),
        )

        // Mock getItem to return Team with timestamps
        mockGetItem.mockImplementation((input: any) => {
          const pkValue = input.Key.pk.S as string
          if (pkValue.includes("#teamts#")) {
            return Promise.resolve({
              Item: toAttributeMap({
                pk: pkValue,
                sk: "$myapp#v1#TeamTS",
                id: "team-1",
                name: "Australia",
                country: "AU",
                createdAt: "2024-01-01T00:00:00.000Z",
                updatedAt: "2024-01-01T00:00:00.000Z",
                __edd_e__: "TeamTS",
              }),
            })
          }
          if (pkValue.includes("#player#")) {
            return Promise.resolve({
              Item: toAttributeMap({
                pk: pkValue,
                sk: "$myapp#v1#Player",
                id: "player-1",
                displayName: "Steve Smith",
                __edd_e__: "Player",
              }),
            })
          }
          return Promise.resolve({})
        })
        mockPutItem.mockResolvedValue({})

        class SelectionWithTSTeam extends Schema.Class<SelectionWithTSTeam>("SelectionWithTSTeam")({
          selectionId: Schema.String,
          team: Team.pipe(DynamoModel.ref),
          player: Player.pipe(DynamoModel.ref),
          role: Schema.String,
        }) {}

        const SelectionWithTSTeamEntity = withConfig(
          Entity.make({
            model: SelectionWithTSTeam,
            entityType: "SelectionWithTSTeam",
            primaryKey: {
              pk: { field: "pk", composite: ["selectionId"] },
              sk: { field: "sk", composite: [] },
            },
            refs: {
              team: { entity: TeamWithTimestamps },
              player: { entity: PlayerEntity },
            },
          }),
        )

        yield* SelectionWithTSTeamEntity.put({
          selectionId: "sel-1",
          teamId: "team-1",
          playerId: "player-1",
          role: "Batter",
        }).asEffect()

        const putCall = mockPutItem.mock.calls[0]![0]
        const embeddedTeam = putCall.Item.team.M

        // Domain data should be present
        expect(embeddedTeam.id.S).toBe("team-1")
        expect(embeddedTeam.name.S).toBe("Australia")
        expect(embeddedTeam.country.S).toBe("AU")

        // System fields should NOT be in the embedded data
        // (asModel returns only domain fields, which is what we spread)
        expect(embeddedTeam.createdAt).toBeUndefined()
        expect(embeddedTeam.updatedAt).toBeUndefined()
        expect(embeddedTeam.__edd_e__).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("multiple refs are fetched in parallel", () =>
      Effect.gen(function* () {
        // Track call order to verify parallelism
        const callOrder: string[] = []

        mockGetItem.mockImplementation((input: any) => {
          const pkValue = input.Key.pk.S as string
          if (pkValue.includes("#team#")) {
            callOrder.push("team")
            return Promise.resolve({
              Item: toAttributeMap({
                pk: pkValue,
                sk: "$myapp#v1#Team",
                id: "team-1",
                name: "Australia",
                country: "AU",
                __edd_e__: "Team",
              }),
            })
          }
          if (pkValue.includes("#player#")) {
            callOrder.push("player")
            return Promise.resolve({
              Item: toAttributeMap({
                pk: pkValue,
                sk: "$myapp#v1#Player",
                id: "player-1",
                displayName: "Steve Smith",
                __edd_e__: "Player",
              }),
            })
          }
          return Promise.resolve({})
        })
        mockPutItem.mockResolvedValue({})

        yield* SelectionEntity.put({
          selectionId: "sel-1",
          teamId: "team-1",
          playerId: "player-1",
          role: "Batter",
        }).asEffect()

        // Both refs should have been fetched (2 getItem calls)
        expect(mockGetItem).toHaveBeenCalledTimes(2)
        expect(callOrder).toHaveLength(2)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update with changed ref ID re-hydrates", () =>
      Effect.gen(function* () {
        // Mock getItem for both the update's read and the ref hydration
        let getCallCount = 0
        mockGetItem.mockImplementation((input: any) => {
          getCallCount++
          const pkValue = input.Key.pk.S as string
          if (pkValue.includes("#team#")) {
            return Promise.resolve({
              Item: toAttributeMap({
                pk: pkValue,
                sk: "$myapp#v1#Team",
                id: "team-2",
                name: "India",
                country: "IN",
                __edd_e__: "Team",
              }),
            })
          }
          // For the update read (current item)
          return Promise.resolve({
            Item: toAttributeMap({
              pk: pkValue,
              sk: "$myapp#v1#TeamPlayerSelection",
              selectionId: "sel-1",
              team: { id: "team-1", name: "Australia", country: "AU" },
              player: { id: "player-1", displayName: "Steve Smith" },
              role: "Batter",
              __edd_e__: "TeamPlayerSelection",
            }),
          })
        })
        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#TeamPlayerSelection#sel-1",
            sk: "$myapp#v1#TeamPlayerSelection",
            selectionId: "sel-1",
            team: { id: "team-2", name: "India", country: "IN" },
            player: { id: "player-1", displayName: "Steve Smith" },
            role: "Batter",
            __edd_e__: "TeamPlayerSelection",
          }),
        })

        yield* SelectionEntity.update({ selectionId: "sel-1" }).pipe(
          Entity.set({ teamId: "team-2" }),
          Entity.asModel,
        )

        // Should have called getItem for the team ref hydration
        expect(getCallCount).toBeGreaterThanOrEqual(1)

        // The updateItem call should have the embedded team data
        const updateCall = mockUpdateItem.mock.calls[0]![0]
        // The SET clause should reference the team field (hydrated data), not teamId
        expect(updateCall.ExpressionAttributeNames).toBeDefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it("Entity.make with refs validates field in model", () => {
      expect(() =>
        withConfig(
          Entity.make({
            model: TeamPlayerSelection,
            entityType: "Test",
            primaryKey: {
              pk: { field: "pk", composite: ["selectionId"] },
              sk: { field: "sk", composite: [] },
            },
            refs: { nonexistent: { entity: TeamEntity } } as any,
          }),
        ),
      ).toThrow("does not exist in the model")
    })

    it("createSchema omits PK composites from input", () => {
      const decode = Schema.decodeUnknownSync(SelectionEntity.createSchema)
      const result = decode({
        teamId: "team-1",
        playerId: "player-1",
        role: "Batter",
      })
      expect(result.teamId).toBe("team-1")
      expect(result.playerId).toBe("player-1")
      expect(result.role).toBe("Batter")
      // selectionId (PK composite) should not be required
      expect((result as any).selectionId).toBeUndefined()
    })

    it("inputSchema has ref ID fields from identifier schema", () => {
      const decode = Schema.decodeUnknownSync(SelectionEntity.inputSchema)
      const result = decode({
        selectionId: "sel-1",
        teamId: "team-1",
        playerId: "player-1",
        role: "Batter",
      })
      expect(result.selectionId).toBe("sel-1")
      expect(result.teamId).toBe("team-1")
      expect(result.playerId).toBe("player-1")
      expect(result.role).toBe("Batter")
    })

    it("updateSchema has optional ref ID fields", () => {
      const decode = Schema.decodeUnknownSync(SelectionEntity.updateSchema)
      // All fields optional, can provide just one ref ID
      const result = decode({ teamId: "team-2" })
      expect(result.teamId).toBe("team-2")
    })

    it("inputSchema uses branded identifier schema for ref IDs", () => {
      const BrandedTeamId = Schema.String.pipe(Schema.brand("BTeamId"))
      const BrandedPlayerId = Schema.String.pipe(Schema.brand("BPlayerId"))

      class BTeam extends Schema.Class<BTeam>("BTeam")({
        id: BrandedTeamId.pipe(DynamoModel.identifier),
        name: Schema.String,
      }) {}

      class BPlayer extends Schema.Class<BPlayer>("BPlayer")({
        id: BrandedPlayerId.pipe(DynamoModel.identifier),
        name: Schema.String,
      }) {}

      class BSel extends Schema.Class<BSel>("BSel")({
        id: Schema.String,
        team: BTeam.pipe(DynamoModel.ref),
        player: BPlayer.pipe(DynamoModel.ref),
        role: Schema.String,
      }) {}

      const BTeamEntity = withConfig(
        Entity.make({
          model: BTeam,
          entityType: "BTeam",
          primaryKey: {
            pk: { field: "pk", composite: ["id"] },
            sk: { field: "sk", composite: [] },
          },
        }),
      )

      const BPlayerEntity = withConfig(
        Entity.make({
          model: BPlayer,
          entityType: "BPlayer",
          primaryKey: {
            pk: { field: "pk", composite: ["id"] },
            sk: { field: "sk", composite: [] },
          },
        }),
      )

      const BSelEntity = withConfig(
        Entity.make({
          model: BSel,
          entityType: "BSel",
          primaryKey: {
            pk: { field: "pk", composite: ["id"] },
            sk: { field: "sk", composite: [] },
          },
          refs: {
            team: { entity: BTeamEntity },
            player: { entity: BPlayerEntity },
          },
        }),
      )

      // inputSchema should accept plain strings (branded types decode from string)
      const decode = Schema.decodeUnknownSync(BSelEntity.inputSchema)
      const result = decode({
        id: "sel-1",
        teamId: "team-1",
        playerId: "player-1",
        role: "Batter",
      })
      expect(result.teamId).toBe("team-1")
      expect(result.playerId).toBe("player-1")
    })
  })

  // ---------------------------------------------------------------------------
  // Cascade combinator
  // ---------------------------------------------------------------------------

  describe("cascade combinator", () => {
    // --- Models for cascade tests ---
    class CascadePlayer extends Schema.Class<CascadePlayer>("CascadePlayer")({
      playerId: Schema.String.pipe(DynamoModel.identifier),
      displayName: Schema.String,
      position: Schema.String,
    }) {}

    class CascadeSelection extends Schema.Class<CascadeSelection>("CascadeSelection")({
      selectionId: Schema.String,
      player: CascadePlayer.pipe(DynamoModel.ref),
      role: Schema.String,
    }) {}

    class CascadeMatchPlayer extends Schema.Class<CascadeMatchPlayer>("CascadeMatchPlayer")({
      matchPlayerId: Schema.String,
      player: CascadePlayer.pipe(DynamoModel.ref),
      score: Schema.Number,
    }) {}

    const CascadePlayerEntity = withConfig(
      Entity.make({
        model: CascadePlayer,
        entityType: "CascadePlayer",
        primaryKey: {
          pk: { field: "pk", composite: ["playerId"] },
          sk: { field: "sk", composite: [] },
        },
      }),
    )

    const CascadeSelectionEntity = withConfig(
      Entity.make({
        model: CascadeSelection,
        entityType: "CascadeSelection",
        primaryKey: {
          pk: { field: "pk", composite: ["selectionId"] },
          sk: { field: "sk", composite: [] },
        },
        refs: {
          player: {
            entity: CascadePlayerEntity,
            cascade: { index: "gsi2", pk: { field: "gsi2pk" }, sk: { field: "gsi2sk" } },
          },
        },
      }),
    )

    const CascadeMatchPlayerEntity = withConfig(
      Entity.make({
        model: CascadeMatchPlayer,
        entityType: "CascadeMatchPlayer",
        primaryKey: {
          pk: { field: "pk", composite: ["matchPlayerId"] },
          sk: { field: "sk", composite: [] },
        },
        refs: {
          player: {
            entity: CascadePlayerEntity,
            cascade: { index: "gsi3", pk: { field: "gsi3pk" }, sk: { field: "gsi3sk" } },
          },
        },
      }),
    )

    it("auto-generates cascade indexes from cascade config", () => {
      expect(CascadeSelectionEntity.indexes).toHaveProperty("_cascade_player")
      const idx = (CascadeSelectionEntity.indexes as any)._cascade_player
      expect(idx.index).toBe("gsi2")
      expect(idx.pk).toEqual({ field: "gsi2pk", composite: ["playerId"] })
      expect(idx.sk).toEqual({ field: "gsi2sk", composite: ["selectionId"] })
    })

    it("stores cascade config on UpdateState", () => {
      const op = CascadePlayerEntity.update({ playerId: "p-1" }).pipe(
        Entity.set({ displayName: "New Name" }),
        Entity.cascade({ targets: [CascadeSelectionEntity] }),
      )
      expect(op._updateState.cascade).toEqual({
        targets: [CascadeSelectionEntity],
      })
    })

    it("stores cascade config with filter and mode", () => {
      const op = CascadePlayerEntity.update({ playerId: "p-1" }).pipe(
        Entity.set({ displayName: "New Name" }),
        Entity.cascade({
          targets: [CascadeSelectionEntity],
          filter: { role: "Captain" },
          mode: "transactional",
        }),
      )
      expect(op._updateState.cascade).toEqual({
        targets: [CascadeSelectionEntity],
        filter: { role: "Captain" },
        mode: "transactional",
      })
    })

    it.effect("cascade queries target GSI and updates matching items (eventual mode)", () =>
      Effect.gen(function* () {
        // Mock: updateItem for the source entity update
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#CascadePlayer#p-1",
            sk: "$myapp#v1#CascadePlayer",
            playerId: "p-1",
            displayName: "Steven Smith",
            position: "Batter",
            __edd_e__: "CascadePlayer",
          }),
        })

        // Mock: query the target GSI to find cascade targets
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#CascadeSelection#sel-1",
              sk: "$myapp#v1#CascadeSelection",
              selectionId: "sel-1",
              player: { playerId: "p-1", displayName: "Steve Smith", position: "Batter" },
              role: "Captain",
              __edd_e__: "CascadeSelection",
              gsi2pk: "$myapp#v1#CascadeSelection#p-1",
              gsi2sk: "$myapp#v1#CascadeSelection#sel-1",
            }),
          ],
          LastEvaluatedKey: undefined,
        })

        // Mock: updateItem for cascade target update
        mockUpdateItem.mockResolvedValueOnce({})

        yield* CascadePlayerEntity.update({ playerId: "p-1" }).pipe(
          Entity.set({ displayName: "Steven Smith" }),
          Entity.cascade({ targets: [CascadeSelectionEntity] }),
          Entity.asModel,
        )

        // Verify: GSI query was made
        expect(mockQuery).toHaveBeenCalledTimes(1)
        const queryCall = mockQuery.mock.calls[0]![0]
        expect(queryCall.IndexName).toBe("gsi2")
        expect(queryCall.ExpressionAttributeValues[":pk"].S).toContain("p-1")
        expect(queryCall.ExpressionAttributeValues[":et0"].S).toBe("CascadeSelection")

        // Verify: updateItem was called for the source + 1 cascade target
        expect(mockUpdateItem).toHaveBeenCalledTimes(2)
        const cascadeUpdate = mockUpdateItem.mock.calls[1]![0]
        expect(cascadeUpdate.UpdateExpression).toBe("SET #ref = :refData")
        expect(cascadeUpdate.ExpressionAttributeNames["#ref"]).toBe("player")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("cascade with filter adds FilterExpression conditions", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#CascadePlayer#p-1",
            sk: "$myapp#v1#CascadePlayer",
            playerId: "p-1",
            displayName: "Steven Smith",
            position: "Batter",
            __edd_e__: "CascadePlayer",
          }),
        })

        mockQuery.mockResolvedValueOnce({
          Items: [],
          LastEvaluatedKey: undefined,
        })

        yield* CascadePlayerEntity.update({ playerId: "p-1" }).pipe(
          Entity.set({ displayName: "Steven Smith" }),
          Entity.cascade({
            targets: [CascadeSelectionEntity],
            filter: { role: "Captain" },
          }),
          Entity.asModel,
        )

        const queryCall = mockQuery.mock.calls[0]![0]
        expect(queryCall.FilterExpression).toContain("#cf0 = :cf0")
        expect(queryCall.ExpressionAttributeNames["#cf0"]).toBe("role")
        expect(queryCall.ExpressionAttributeValues[":cf0"].S).toBe("Captain")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("cascade in transactional mode uses transactWriteItems", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#CascadePlayer#p-1",
            sk: "$myapp#v1#CascadePlayer",
            playerId: "p-1",
            displayName: "Steven Smith",
            position: "Batter",
            __edd_e__: "CascadePlayer",
          }),
        })

        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#CascadeSelection#sel-1",
              sk: "$myapp#v1#CascadeSelection",
              selectionId: "sel-1",
              player: { playerId: "p-1", displayName: "Steve Smith", position: "Batter" },
              role: "Captain",
              __edd_e__: "CascadeSelection",
              gsi2pk: "$myapp#v1#CascadeSelection#p-1",
              gsi2sk: "$myapp#v1#CascadeSelection#sel-1",
            }),
          ],
          LastEvaluatedKey: undefined,
        })

        mockTransactWriteItems.mockResolvedValueOnce({})

        yield* CascadePlayerEntity.update({ playerId: "p-1" }).pipe(
          Entity.set({ displayName: "Steven Smith" }),
          Entity.cascade({
            targets: [CascadeSelectionEntity],
            mode: "transactional",
          }),
          Entity.asModel,
        )

        // Verify: transactWriteItems was used, not updateItem for cascade
        expect(mockTransactWriteItems).toHaveBeenCalledTimes(1)
        const txCall = mockTransactWriteItems.mock.calls[0]![0]
        expect(txCall.TransactItems).toHaveLength(1)
        expect(txCall.TransactItems[0].Update.UpdateExpression).toBe("SET #ref = :refData")
        expect(txCall.TransactItems[0].Update.ExpressionAttributeNames["#ref"]).toBe("player")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("transactional cascade fails when DynamoDB rejects >100 items (#144)", () =>
      Effect.gen(function* () {
        mockTransactWriteItems.mockRejectedValueOnce(awsValidationException(DDB_TOO_MANY_ITEMS))
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#CascadePlayer#p-1",
            sk: "$myapp#v1#CascadePlayer",
            playerId: "p-1",
            displayName: "Steven Smith",
            position: "Batter",
            __edd_e__: "CascadePlayer",
          }),
        })

        // Return 101 items from GSI query
        const items = Array.from({ length: 101 }, (_, i) =>
          toAttributeMap({
            pk: `$myapp#v1#CascadeSelection#sel-${i}`,
            sk: "$myapp#v1#CascadeSelection",
            selectionId: `sel-${i}`,
            player: { playerId: "p-1", displayName: "Steve Smith", position: "Batter" },
            role: "Captain",
            __edd_e__: "CascadeSelection",
            gsi2pk: "$myapp#v1#CascadeSelection#p-1",
            gsi2sk: `$myapp#v1#CascadeSelection#sel-${i}`,
          }),
        )

        mockQuery.mockResolvedValueOnce({
          Items: items,
          LastEvaluatedKey: undefined,
        })

        const error = yield* CascadePlayerEntity.update({ playerId: "p-1" })
          .pipe(
            Entity.set({ displayName: "Steven Smith" }),
            Entity.cascade({
              targets: [CascadeSelectionEntity],
              mode: "transactional",
            }),
          )
          .asEffect()
          .pipe(Effect.flip)

        expect(error._tag).toBe("CascadePartialFailure")
        if (error._tag === "CascadePartialFailure") {
          expect(error.failed).toBe(101)
          expect(error.succeeded).toBe(0)
          const diagnosed = error.errors[0] as ValidationError
          expect(diagnosed._tag).toBe("ValidationError")
          expect(String(diagnosed.cause)).toContain("holds 101 items")
        }
        expect(mockTransactWriteItems).toHaveBeenCalledOnce()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("eventual cascade: an item grown past 400 KB is named in errors (#144)", () =>
      Effect.gen(function* () {
        mockUpdateItem
          .mockResolvedValueOnce({
            Attributes: toAttributeMap({
              pk: "$myapp#v1#CascadePlayer#p-1",
              sk: "$myapp#v1#CascadePlayer",
              playerId: "p-1",
              displayName: "Steven Smith",
              position: "Batter",
              __edd_e__: "CascadePlayer",
            }),
          })
          .mockRejectedValueOnce(awsValidationException(DDB_ITEM_SIZE_UPDATE))
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#CascadeSelection#sel-0",
              sk: "$myapp#v1#CascadeSelection",
              selectionId: "sel-0",
              player: { playerId: "p-1", displayName: "Steve Smith", position: "Batter" },
              role: "Captain",
              __edd_e__: "CascadeSelection",
              gsi2pk: "$myapp#v1#CascadeSelection#p-1",
              gsi2sk: "$myapp#v1#CascadeSelection#sel-0",
            }),
          ],
          LastEvaluatedKey: undefined,
        })

        const error = yield* CascadePlayerEntity.update({ playerId: "p-1" })
          .pipe(
            Entity.set({ displayName: "Steven Smith" }),
            Entity.cascade({ targets: [CascadeSelectionEntity], mode: "eventual" }),
          )
          .asEffect()
          .pipe(Effect.flip)

        expect(error._tag).toBe("CascadePartialFailure")
        if (error._tag === "CascadePartialFailure") {
          const diagnosed = error.errors[0] as ValidationError
          expect(diagnosed._tag).toBe("ValidationError")
          expect(diagnosed.entityType).toBe("CascadeSelection")
          expect(String(diagnosed.cause)).toContain(
            "the cascade update of CascadeSelection, at pk=$myapp#v1#CascadeSelection#sel-0",
          )
        }
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("CascadePartialFailure on partial failure in eventual mode", () =>
      Effect.gen(function* () {
        mockUpdateItem
          // Source update succeeds
          .mockResolvedValueOnce({
            Attributes: toAttributeMap({
              pk: "$myapp#v1#CascadePlayer#p-1",
              sk: "$myapp#v1#CascadePlayer",
              playerId: "p-1",
              displayName: "Steven Smith",
              position: "Batter",
              __edd_e__: "CascadePlayer",
            }),
          })
          // First cascade target succeeds
          .mockResolvedValueOnce({})
          // Second cascade target fails
          .mockRejectedValueOnce(new Error("Simulated DynamoDB failure"))

        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#CascadeSelection#sel-1",
              sk: "$myapp#v1#CascadeSelection",
              selectionId: "sel-1",
              player: { playerId: "p-1", displayName: "Steve Smith", position: "Batter" },
              role: "Captain",
              __edd_e__: "CascadeSelection",
              gsi2pk: "$myapp#v1#CascadeSelection#p-1",
              gsi2sk: "$myapp#v1#CascadeSelection#sel-1",
            }),
            toAttributeMap({
              pk: "$myapp#v1#CascadeSelection#sel-2",
              sk: "$myapp#v1#CascadeSelection",
              selectionId: "sel-2",
              player: { playerId: "p-1", displayName: "Steve Smith", position: "Batter" },
              role: "Vice Captain",
              __edd_e__: "CascadeSelection",
              gsi2pk: "$myapp#v1#CascadeSelection#p-1",
              gsi2sk: "$myapp#v1#CascadeSelection#sel-2",
            }),
          ],
          LastEvaluatedKey: undefined,
        })

        const error = yield* CascadePlayerEntity.update({ playerId: "p-1" })
          .pipe(
            Entity.set({ displayName: "Steven Smith" }),
            Entity.cascade({ targets: [CascadeSelectionEntity] }),
          )
          .asEffect()
          .pipe(Effect.flip)

        expect(error._tag).toBe("CascadePartialFailure")
        if (error._tag === "CascadePartialFailure") {
          expect(error.sourceEntity).toBe("CascadePlayer")
          expect(error.sourceId).toBe("p-1")
          expect(error.succeeded).toBe(1)
          expect(error.failed).toBe(1)
          expect(error.errors).toHaveLength(1)
        }
      }).pipe(Effect.provide(TestLayer)),
    )

    // --- Targets keyed by other attribute names (C2: cascade read `item.pk` /
    // `item.sk` regardless of the target's primary key) ---
    class CascadeRoster extends Schema.Class<CascadeRoster>("CascadeRoster")({
      rosterId: Schema.String,
      player: CascadePlayer.pipe(DynamoModel.ref),
    }) {}

    const CascadeRosterEntity = withConfig(
      Entity.make({
        model: CascadeRoster,
        entityType: "CascadeRoster",
        primaryKey: {
          pk: { field: "PK", composite: ["rosterId"] },
          sk: { field: "SK", composite: [] },
        },
        refs: {
          player: {
            entity: CascadePlayerEntity,
            cascade: { index: "GSI4", pk: { field: "GSI4PK" }, sk: { field: "GSI4SK" } },
          },
        },
      }),
    )

    const sourcePlayerUpdate = () =>
      mockUpdateItem.mockResolvedValueOnce({
        Attributes: toAttributeMap({
          pk: "$myapp#v1#CascadePlayer#p-1",
          sk: "$myapp#v1#CascadePlayer",
          playerId: "p-1",
          displayName: "Steven Smith",
          position: "Batter",
          __edd_e__: "CascadePlayer",
        }),
      })

    const rosterRow = (rosterId: string) =>
      toAttributeMap({
        PK: `$myapp#v1#CascadeRoster#${rosterId}`,
        SK: "$myapp#v1#CascadeRoster",
        rosterId,
        player: { playerId: "p-1", displayName: "Steve Smith", position: "Batter" },
        __edd_e__: "CascadeRoster",
        GSI4PK: "$myapp#v1#CascadeRoster#p-1",
        GSI4SK: `$myapp#v1#CascadeRoster#${rosterId}`,
      })

    const selectionRow = (selectionId: string) =>
      toAttributeMap({
        pk: `$myapp#v1#CascadeSelection#${selectionId}`,
        sk: "$myapp#v1#CascadeSelection",
        selectionId,
        player: { playerId: "p-1", displayName: "Steve Smith", position: "Batter" },
        role: "Captain",
        __edd_e__: "CascadeSelection",
        gsi2pk: "$myapp#v1#CascadeSelection#p-1",
        gsi2sk: `$myapp#v1#CascadeSelection#${selectionId}`,
      })

    it.effect(
      "eventual cascade keys each update by the target's primary-key fields (PK / SK)",
      () =>
        Effect.gen(function* () {
          sourcePlayerUpdate()
          mockQuery.mockResolvedValueOnce({
            Items: [rosterRow("r-1")],
            LastEvaluatedKey: undefined,
          })
          mockUpdateItem.mockResolvedValueOnce({})

          yield* CascadePlayerEntity.update({ playerId: "p-1" }).pipe(
            Entity.set({ displayName: "Steven Smith" }),
            Entity.cascade({ targets: [CascadeRosterEntity], mode: "eventual" }),
            Entity.asModel,
          )

          expect(mockQuery.mock.calls[0]![0].IndexName).toBe("GSI4")
          expect(mockUpdateItem).toHaveBeenCalledTimes(2)
          expect(mockUpdateItem.mock.calls[1]![0].Key).toEqual({
            PK: { S: "$myapp#v1#CascadeRoster#r-1" },
            SK: { S: "$myapp#v1#CascadeRoster" },
          })
        }).pipe(Effect.provide(TestLayer)),
    )

    it.effect(
      "transactional cascade keys each entry by its own target's primary-key fields (mixed targets)",
      () =>
        Effect.gen(function* () {
          sourcePlayerUpdate()
          mockQuery
            .mockResolvedValueOnce({ Items: [selectionRow("sel-1")], LastEvaluatedKey: undefined })
            .mockResolvedValueOnce({ Items: [rosterRow("r-1")], LastEvaluatedKey: undefined })
          mockTransactWriteItems.mockResolvedValueOnce({})

          yield* CascadePlayerEntity.update({ playerId: "p-1" }).pipe(
            Entity.set({ displayName: "Steven Smith" }),
            Entity.cascade({
              targets: [CascadeSelectionEntity, CascadeRosterEntity],
              mode: "transactional",
            }),
            Entity.asModel,
          )

          const txCall = mockTransactWriteItems.mock.calls[0]![0]
          expect(txCall.TransactItems.map((item: any) => item.Update.Key)).toEqual([
            {
              pk: { S: "$myapp#v1#CascadeSelection#sel-1" },
              sk: { S: "$myapp#v1#CascadeSelection" },
            },
            {
              PK: { S: "$myapp#v1#CascadeRoster#r-1" },
              SK: { S: "$myapp#v1#CascadeRoster" },
            },
          ])
        }).pipe(Effect.provide(TestLayer)),
    )

    it.effect(
      "transactional cascade diagnosis names each entry by its own target's key fields",
      () =>
        Effect.gen(function* () {
          sourcePlayerUpdate()
          mockQuery
            .mockResolvedValueOnce({ Items: [selectionRow("sel-1")], LastEvaluatedKey: undefined })
            .mockResolvedValueOnce({ Items: [rosterRow("r-1")], LastEvaluatedKey: undefined })
          mockTransactWriteItems.mockRejectedValueOnce(
            awsTransactionCanceled([
              { Code: "None" },
              { Code: "ValidationError", Message: DDB_ITEM_SIZE_UPDATE },
            ]),
          )

          const error = yield* CascadePlayerEntity.update({ playerId: "p-1" })
            .pipe(
              Entity.set({ displayName: "Steven Smith" }),
              Entity.cascade({
                targets: [CascadeSelectionEntity, CascadeRosterEntity],
                mode: "transactional",
              }),
            )
            .asEffect()
            .pipe(Effect.flip)

          expect(error._tag).toBe("CascadePartialFailure")
          if (error._tag === "CascadePartialFailure") {
            const diagnosed = error.errors[0] as ValidationError
            expect(diagnosed._tag).toBe("ValidationError")
            expect(String(diagnosed.cause)).toContain(
              "the cascade update of CascadeRoster (item 1), at " +
                "PK=$myapp#v1#CascadeRoster#r-1, SK=$myapp#v1#CascadeRoster",
            )
          }
        }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("eventual cascade diagnosis names the update by the target's key fields", () =>
      Effect.gen(function* () {
        sourcePlayerUpdate()
        mockUpdateItem.mockRejectedValueOnce(awsValidationException(DDB_ITEM_SIZE_UPDATE))
        mockQuery.mockResolvedValueOnce({ Items: [rosterRow("r-1")], LastEvaluatedKey: undefined })

        const error = yield* CascadePlayerEntity.update({ playerId: "p-1" })
          .pipe(
            Entity.set({ displayName: "Steven Smith" }),
            Entity.cascade({ targets: [CascadeRosterEntity], mode: "eventual" }),
          )
          .asEffect()
          .pipe(Effect.flip)

        expect(error._tag).toBe("CascadePartialFailure")
        if (error._tag === "CascadePartialFailure") {
          const diagnosed = error.errors[0] as ValidationError
          expect(diagnosed._tag).toBe("ValidationError")
          expect(String(diagnosed.cause)).toContain(
            "the cascade update of CascadeRoster, at " +
              "PK=$myapp#v1#CascadeRoster#r-1, SK=$myapp#v1#CascadeRoster",
          )
        }
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("cascade skips targets with no matching ref", () =>
      Effect.gen(function* () {
        // Target entity has no ref pointing to source — should be skipped
        class Unrelated extends Schema.Class<Unrelated>("Unrelated")({
          unrelatedId: Schema.String,
          name: Schema.String,
        }) {}

        const UnrelatedEntity = withConfig(
          Entity.make({
            model: Unrelated,
            entityType: "Unrelated",
            primaryKey: {
              pk: { field: "pk", composite: ["unrelatedId"] },
              sk: { field: "sk", composite: [] },
            },
          }),
        )

        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#CascadePlayer#p-1",
            sk: "$myapp#v1#CascadePlayer",
            playerId: "p-1",
            displayName: "Steven Smith",
            position: "Batter",
            __edd_e__: "CascadePlayer",
          }),
        })

        yield* CascadePlayerEntity.update({ playerId: "p-1" }).pipe(
          Entity.set({ displayName: "Steven Smith" }),
          Entity.cascade({ targets: [UnrelatedEntity as any] }),
          Entity.asModel,
        )

        // No GSI query or cascade update should happen
        expect(mockQuery).not.toHaveBeenCalled()
        // Only the source update
        expect(mockUpdateItem).toHaveBeenCalledTimes(1)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("cascade handles paginated GSI results", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#CascadePlayer#p-1",
            sk: "$myapp#v1#CascadePlayer",
            playerId: "p-1",
            displayName: "Steven Smith",
            position: "Batter",
            __edd_e__: "CascadePlayer",
          }),
        })

        // First page
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#CascadeSelection#sel-1",
              sk: "$myapp#v1#CascadeSelection",
              selectionId: "sel-1",
              player: { playerId: "p-1", displayName: "Steve Smith", position: "Batter" },
              role: "Captain",
              __edd_e__: "CascadeSelection",
              gsi2pk: "$myapp#v1#CascadeSelection#p-1",
              gsi2sk: "$myapp#v1#CascadeSelection#sel-1",
            }),
          ],
          LastEvaluatedKey: toAttributeMap({ pk: "continue", sk: "here" }),
        })

        // Second page
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#CascadeSelection#sel-2",
              sk: "$myapp#v1#CascadeSelection",
              selectionId: "sel-2",
              player: { playerId: "p-1", displayName: "Steve Smith", position: "Batter" },
              role: "Vice Captain",
              __edd_e__: "CascadeSelection",
              gsi2pk: "$myapp#v1#CascadeSelection#p-1",
              gsi2sk: "$myapp#v1#CascadeSelection#sel-2",
            }),
          ],
          LastEvaluatedKey: undefined,
        })

        // Two cascade updates
        mockUpdateItem.mockResolvedValueOnce({})
        mockUpdateItem.mockResolvedValueOnce({})

        yield* CascadePlayerEntity.update({ playerId: "p-1" }).pipe(
          Entity.set({ displayName: "Steven Smith" }),
          Entity.cascade({ targets: [CascadeSelectionEntity] }),
          Entity.asModel,
        )

        // Two pages queried
        expect(mockQuery).toHaveBeenCalledTimes(2)
        // Source update + 2 cascade updates
        expect(mockUpdateItem).toHaveBeenCalledTimes(3)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("cascade propagates domain-only data (no system fields)", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#CascadePlayer#p-1",
            sk: "$myapp#v1#CascadePlayer",
            playerId: "p-1",
            displayName: "Steven Smith",
            position: "Batter",
            __edd_e__: "CascadePlayer",
          }),
        })

        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#CascadeSelection#sel-1",
              sk: "$myapp#v1#CascadeSelection",
              selectionId: "sel-1",
              player: { playerId: "p-1", displayName: "Steve Smith", position: "Batter" },
              role: "Captain",
              __edd_e__: "CascadeSelection",
              gsi2pk: "$myapp#v1#CascadeSelection#p-1",
              gsi2sk: "$myapp#v1#CascadeSelection#sel-1",
            }),
          ],
          LastEvaluatedKey: undefined,
        })

        mockUpdateItem.mockResolvedValueOnce({})

        yield* CascadePlayerEntity.update({ playerId: "p-1" }).pipe(
          Entity.set({ displayName: "Steven Smith" }),
          Entity.cascade({ targets: [CascadeSelectionEntity] }),
          Entity.asModel,
        )

        // Check the cascade update's ref data
        const cascadeUpdate = mockUpdateItem.mock.calls[1]![0]
        const refData = cascadeUpdate.ExpressionAttributeValues[":refData"]

        // Should contain domain fields
        expect(refData.M.playerId.S).toBe("p-1")
        expect(refData.M.displayName.S).toBe("Steven Smith")
        expect(refData.M.position.S).toBe("Batter")

        // Should NOT contain system fields
        expect(refData.M.pk).toBeUndefined()
        expect(refData.M.sk).toBeUndefined()
        expect(refData.M.__edd_e__).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it("Entity._resolvedRefs is accessible", () => {
      expect(CascadeSelectionEntity._resolvedRefs).toHaveLength(1)
      expect(CascadeSelectionEntity._resolvedRefs[0]!.fieldName).toBe("player")
      expect(CascadeSelectionEntity._resolvedRefs[0]!.idFieldName).toBe("playerId")
      expect(CascadeSelectionEntity._resolvedRefs[0]!.refEntityType).toBe("CascadePlayer")
    })

    it.effect("cascade to multiple target entity types", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#CascadePlayer#p-1",
            sk: "$myapp#v1#CascadePlayer",
            playerId: "p-1",
            displayName: "Steven Smith",
            position: "Batter",
            __edd_e__: "CascadePlayer",
          }),
        })

        // First target: CascadeSelection
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#CascadeSelection#sel-1",
              sk: "$myapp#v1#CascadeSelection",
              selectionId: "sel-1",
              player: { playerId: "p-1", displayName: "Steve Smith", position: "Batter" },
              role: "Captain",
              __edd_e__: "CascadeSelection",
              gsi2pk: "$myapp#v1#CascadeSelection#p-1",
              gsi2sk: "$myapp#v1#CascadeSelection#sel-1",
            }),
          ],
          LastEvaluatedKey: undefined,
        })

        // Second target: CascadeMatchPlayer
        mockQuery.mockResolvedValueOnce({
          Items: [
            toAttributeMap({
              pk: "$myapp#v1#CascadeMatchPlayer#mp-1",
              sk: "$myapp#v1#CascadeMatchPlayer",
              matchPlayerId: "mp-1",
              player: { playerId: "p-1", displayName: "Steve Smith", position: "Batter" },
              score: 42,
              __edd_e__: "CascadeMatchPlayer",
              gsi3pk: "$myapp#v1#CascadeMatchPlayer#p-1",
              gsi3sk: "$myapp#v1#CascadeMatchPlayer#mp-1",
            }),
          ],
          LastEvaluatedKey: undefined,
        })

        // Two cascade updates
        mockUpdateItem.mockResolvedValueOnce({})
        mockUpdateItem.mockResolvedValueOnce({})

        yield* CascadePlayerEntity.update({ playerId: "p-1" }).pipe(
          Entity.set({ displayName: "Steven Smith" }),
          Entity.cascade({
            targets: [CascadeSelectionEntity, CascadeMatchPlayerEntity],
          }),
          Entity.asModel,
        )

        // Two GSI queries (one per target)
        expect(mockQuery).toHaveBeenCalledTimes(2)
        // Source update + 2 cascade targets
        expect(mockUpdateItem).toHaveBeenCalledTimes(3)

        // Verify different GSIs were queried
        expect(mockQuery.mock.calls[0]![0].IndexName).toBe("gsi2")
        expect(mockQuery.mock.calls[1]![0].IndexName).toBe("gsi3")
      }).pipe(Effect.provide(TestLayer)),
    )

    // -------------------------------------------------------------------------
    // Cascade GSI selection — exact-match preference
    //
    // Regression tests for the bug where findCascadeIndex returned the FIRST
    // GSI whose PK composite contained the source's identifier field, even if
    // that GSI also had additional composites the source couldn't supply.
    // This caused KeyComposer.composePk to throw "Missing composite attribute"
    // at runtime whenever a target had a multi-composite GSI listed before a
    // single-composite cascade-friendly GSI.
    // -------------------------------------------------------------------------
    describe("cascade GSI selection", () => {
      // SquadSelections-style entity: a multi-composite GSI on `playerId`
      // (declared FIRST so the legacy first-match logic would pick it) plus a
      // single-composite GSI on `playerId` (the cascade-safe shape).
      class CascadeSquadSelection extends Schema.Class<CascadeSquadSelection>(
        "CascadeSquadSelection",
      )({
        squadSelectionId: Schema.String,
        player: CascadePlayer.pipe(DynamoModel.ref),
        season: Schema.String,
        series: Schema.String,
        selectionNumber: Schema.Number,
      }) {}

      const CascadeSquadSelectionEntity = withConfig(
        Entity.make({
          model: CascadeSquadSelection,
          entityType: "CascadeSquadSelection",
          primaryKey: {
            pk: { field: "pk", composite: ["squadSelectionId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            // Multi-composite GSI declared first — must NOT be picked.
            byPlayerSeries: {
              name: "gsi1",
              pk: { field: "gsi1pk", composite: ["playerId", "season", "series"] },
              sk: { field: "gsi1sk", composite: ["selectionNumber"] },
            },
            // Single-composite GSI on the same identifier — MUST be picked.
            byPlayer: {
              name: "gsi2",
              pk: { field: "gsi2pk", composite: ["playerId"] },
              sk: { field: "gsi2sk", composite: ["season", "series"] },
            },
          },
          refs: {
            player: { entity: CascadePlayerEntity },
          },
        }),
      )

      it.effect(
        "prefers single-composite GSI even when multi-composite GSI is declared first",
        () =>
          Effect.gen(function* () {
            // Source update succeeds — returns the new player domain data.
            mockUpdateItem.mockResolvedValueOnce({
              Attributes: toAttributeMap({
                pk: "$myapp#v1#CascadePlayer#p-1",
                sk: "$myapp#v1#CascadePlayer",
                playerId: "p-1",
                displayName: "Steven Smith",
                position: "Batter",
                __edd_e__: "CascadePlayer",
              }),
            })

            // Cascade GSI query returns one matching squad selection.
            mockQuery.mockResolvedValueOnce({
              Items: [
                toAttributeMap({
                  pk: "$myapp#v1#CascadeSquadSelection#sq-1",
                  sk: "$myapp#v1#CascadeSquadSelection",
                  squadSelectionId: "sq-1",
                  player: { playerId: "p-1", displayName: "Steve Smith", position: "Batter" },
                  season: "2026",
                  series: "Ashes",
                  selectionNumber: 1,
                  __edd_e__: "CascadeSquadSelection",
                  gsi1pk: "$myapp#v1#CascadeSquadSelection#p-1#2026#Ashes",
                  gsi1sk: "$myapp#v1#CascadeSquadSelection#1",
                  gsi2pk: "$myapp#v1#CascadeSquadSelection#p-1",
                  gsi2sk: "$myapp#v1#CascadeSquadSelection#2026#Ashes",
                }),
              ],
              LastEvaluatedKey: undefined,
            })

            // Cascade target update succeeds.
            mockUpdateItem.mockResolvedValueOnce({})

            yield* CascadePlayerEntity.update({ playerId: "p-1" }).pipe(
              Entity.set({ displayName: "Steven Smith" }),
              Entity.cascade({ targets: [CascadeSquadSelectionEntity] }),
              Entity.asModel,
            )

            // Verify cascade GSI query was issued and chose the SINGLE-composite
            // GSI (gsi2 / byPlayer), not the multi-composite one (gsi1).
            expect(mockQuery).toHaveBeenCalledTimes(1)
            const queryCall = mockQuery.mock.calls[0]![0]
            expect(queryCall.IndexName).toBe("gsi2")
            expect(queryCall.ExpressionAttributeNames["#pk"]).toBe("gsi2pk")
            // The :pk value must contain the player id and NOT contain a
            // season/series segment (which would prove the multi-composite GSI
            // had been picked instead).
            const pkValue = queryCall.ExpressionAttributeValues[":pk"].S as string
            expect(pkValue).toContain("p-1")
            expect(pkValue).not.toContain("2026")
            expect(pkValue).not.toContain("Ashes")

            // Verify cascade target update fired with the new player ref data.
            expect(mockUpdateItem).toHaveBeenCalledTimes(2)
            const cascadeUpdate = mockUpdateItem.mock.calls[1]![0]
            expect(cascadeUpdate.UpdateExpression).toBe("SET #ref = :refData")
            expect(cascadeUpdate.ExpressionAttributeNames["#ref"]).toBe("player")
            const refData = cascadeUpdate.ExpressionAttributeValues[":refData"]
            expect(refData.M.playerId.S).toBe("p-1")
            expect(refData.M.displayName.S).toBe("Steven Smith")
          }).pipe(Effect.provide(TestLayer)),
      )

      // -----------------------------------------------------------------------
      // Defensive case: target has ONLY a multi-composite GSI containing the
      // source identifier (no exact-match GSI exists). The original buggy code
      // would crash with "Missing composite attribute" deep inside KeyComposer.
      // The fix instead surfaces a tagged CascadePartialFailure that explains
      // exactly what's wrong.
      // -----------------------------------------------------------------------
      class CascadeOverComposed extends Schema.Class<CascadeOverComposed>("CascadeOverComposed")({
        ocId: Schema.String,
        player: CascadePlayer.pipe(DynamoModel.ref),
        season: Schema.String,
        series: Schema.String,
      }) {}

      const CascadeOverComposedEntity = withConfig(
        Entity.make({
          model: CascadeOverComposed,
          entityType: "CascadeOverComposed",
          primaryKey: {
            pk: { field: "pk", composite: ["ocId"] },
            sk: { field: "sk", composite: [] },
          },
          indexes: {
            // Only GSI containing playerId — but with extra composites the
            // source CascadePlayer entity can't supply.
            byPlayerSeries: {
              name: "gsi1",
              pk: { field: "gsi1pk", composite: ["playerId", "season", "series"] },
              sk: { field: "gsi1sk", composite: [] },
            },
          },
          refs: {
            player: { entity: CascadePlayerEntity },
          },
        }),
      )

      it.effect("raises CascadePartialFailure when no usable GSI exists", () =>
        Effect.gen(function* () {
          mockUpdateItem.mockResolvedValueOnce({
            Attributes: toAttributeMap({
              pk: "$myapp#v1#CascadePlayer#p-1",
              sk: "$myapp#v1#CascadePlayer",
              playerId: "p-1",
              displayName: "Steven Smith",
              position: "Batter",
              __edd_e__: "CascadePlayer",
            }),
          })

          const error = yield* CascadePlayerEntity.update({ playerId: "p-1" })
            .pipe(
              Entity.set({ displayName: "Steven Smith" }),
              Entity.cascade({ targets: [CascadeOverComposedEntity] }),
            )
            .asEffect()
            .pipe(Effect.flip)

          expect(error._tag).toBe("CascadePartialFailure")
          if (error._tag === "CascadePartialFailure") {
            expect(error.sourceEntity).toBe("CascadePlayer")
            expect(error.sourceId).toBe("p-1")
            expect(error.errors).toHaveLength(1)
            const message = String(error.errors[0])
            expect(message).toContain("CascadeOverComposed")
            expect(message).toContain("playerId")
            // The cascade should NOT have queried or updated anything.
            expect(mockQuery).not.toHaveBeenCalled()
            // Source update was the only updateItem call.
            expect(mockUpdateItem).toHaveBeenCalledTimes(1)
          }
        }).pipe(Effect.provide(TestLayer)),
      )
    })
  })

  // ---------------------------------------------------------------------------
  // Domain-value input decode (issue #19) + timestamps optional-input
  // ---------------------------------------------------------------------------

  describe("domain-value input decode & timestamp collision", () => {
    // Reporter's repro (github issue #19): model declares createdAt as a
    // date-annotated schema, put() accepts a domain DateTime.Utc.
    class Account extends Schema.Class<Account>("Account")({
      id: Schema.String,
      createdAt: Schema.DateTimeUtcFromString,
    }) {}

    const AccountEntity = withConfig(
      Entity.make({
        model: Account,
        entityType: "Account",
        primaryKey: {
          pk: { field: "pk", composite: ["id"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: false,
      }),
    )

    it.effect("put: accepts domain DateTime.Utc for model-declared date field (#19)", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValue({})
        const createdAt = DateTime.makeUnsafe("2024-01-01T00:00:00.000Z")
        yield* AccountEntity.put({ id: "a-1", createdAt }).asEffect()
        const item = mockPutItem.mock.calls[0]![0].Item
        expect(item.createdAt).toEqual({ S: "2024-01-01T00:00:00.000Z" })
      }).pipe(Effect.provide(TestLayer)),
    )

    // Optional-input: model declares createdAt + timestamps:true. User may
    // omit the field (library generates) or supply it (user value wins).
    class AuditedDoc extends Schema.Class<AuditedDoc>("AuditedDoc")({
      id: Schema.String,
      title: Schema.String,
      createdAt: Schema.DateTimeUtcFromString,
      updatedAt: Schema.DateTimeUtcFromString,
    }) {}

    const AuditedDocEntity = withConfig(
      Entity.make({
        model: AuditedDoc,
        entityType: "AuditedDoc",
        primaryKey: {
          pk: { field: "pk", composite: ["id"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
      }),
    )

    it.effect("put: caller may omit colliding timestamp — library generates", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValue({})
        yield* AuditedDocEntity.put({ id: "d-1", title: "hello" }).asEffect()
        const item = mockPutItem.mock.calls[0]![0].Item
        expect(item.createdAt.S).toBeTypeOf("string")
        expect(item.updatedAt.S).toBeTypeOf("string")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("put: caller-supplied timestamp wins over library-generated", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValue({})
        const fixed = DateTime.makeUnsafe("2020-06-15T12:00:00.000Z")
        yield* AuditedDocEntity.put({
          id: "d-2",
          title: "imported",
          createdAt: fixed,
          updatedAt: fixed,
        }).asEffect()
        const item = mockPutItem.mock.calls[0]![0].Item
        expect(item.createdAt).toEqual({ S: "2020-06-15T12:00:00.000Z" })
        expect(item.updatedAt).toEqual({ S: "2020-06-15T12:00:00.000Z" })
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update: .set({ updatedAt }) — user value flows through", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#auditeddoc#d-3",
            sk: "$myapp#v1#auditeddoc",
            id: "d-3",
            title: "x",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-06-01T00:00:00.000Z",
            __edd_e__: "AuditedDoc",
          }),
        })
        const pinned = DateTime.makeUnsafe("2024-06-01T00:00:00.000Z")
        yield* AuditedDocEntity.update({ id: "d-3" })
          .pipe(Entity.set({ updatedAt: pinned }))
          .asEffect()
        const call = mockUpdateItem.mock.calls[0]![0]
        const uaValueKey = Object.keys(call.ExpressionAttributeValues).find(
          (k) =>
            (call.ExpressionAttributeValues as Record<string, { S?: string }>)[k]?.S ===
            "2024-06-01T00:00:00.000Z",
        )
        expect(uaValueKey).toBeDefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    // Domain-adaptive generation: model declares createdAt with a non-default
    // encoding (epoch seconds). Library-generated value uses that storage.
    // Self schema + `storedAs` annotation drives the wire format; transforms
    // paired with `storedAs` would be rejected at Entity.make() time.
    class EpochDoc extends Schema.Class<EpochDoc>("EpochDoc")({
      id: Schema.String,
      createdAt: Schema.DateTimeUtc.pipe(DynamoModel.storedAs(DynamoModel.DateEpochSeconds)),
    }) {}

    const EpochDocEntity = withConfig(
      Entity.make({
        model: EpochDoc,
        entityType: "EpochDoc",
        primaryKey: {
          pk: { field: "pk", composite: ["id"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
      }),
    )

    it.effect("put: library-generated timestamp respects model field encoding", () =>
      Effect.gen(function* () {
        yield* TestClock.adjust(Duration.millis(FROZEN_MS))
        mockPutItem.mockResolvedValue({})
        yield* EpochDocEntity.put({ id: "e-1" }).asEffect()
        const item = mockPutItem.mock.calls[0]![0].Item
        // createdAt stored as epoch-seconds number (not ISO string) because the
        // model field declares DateEpochSeconds storage. Clock-backed timestamp
        // is deterministic under TestClock → exact value.
        expect(item.createdAt.N).toBeTypeOf("string")
        expect(Number.parseInt(item.createdAt.N as string, 10)).toBe(FROZEN_SECONDS)
      }).pipe(Effect.provide(TestLayer)),
    )

    // Non-date collision: library silently yields the field to the user.
    it.effect("put: non-date createdAt collision — user owns the field", () =>
      Effect.gen(function* () {
        class Log extends Schema.Class<Log>("Log")({
          id: Schema.String,
          createdAt: Schema.String, // user-owned "2025-01-15" string, not a timestamp
        }) {}
        const LogEntity = withConfig(
          Entity.make({
            model: Log,
            entityType: "Log",
            primaryKey: {
              pk: { field: "pk", composite: ["id"] },
              sk: { field: "sk", composite: ["createdAt"] },
            },
            timestamps: true, // still active; library manages `updatedAt`
          }),
        )
        mockPutItem.mockResolvedValue({})
        yield* LogEntity.put({ id: "l-1", createdAt: "2025-01-15" }).asEffect()
        const item = mockPutItem.mock.calls[0]![0].Item
        // User's value stored as-is (not overwritten by a library-generated timestamp).
        expect(item.createdAt).toEqual({ S: "2025-01-15" })
        // `updatedAt` is still library-managed (not colliding).
        expect(item.updatedAt.S).toBeTypeOf("string")
      }).pipe(Effect.provide(TestLayer)),
    )

    // `version` declared in the model is allowed when `versioned: true` —
    // purely for type-level visibility (Schema.Class round-tripping, reads).
    // Library retains full control of the write path.
    class VersionedDoc extends Schema.Class<VersionedDoc>("VersionedDoc")({
      id: Schema.String,
      title: Schema.String,
      version: Schema.Number,
    }) {}

    const VersionedDocEntity = withConfig(
      Entity.make({
        model: VersionedDoc,
        entityType: "VersionedDoc",
        primaryKey: {
          pk: { field: "pk", composite: ["id"] },
          sk: { field: "sk", composite: [] },
        },
        versioned: true,
      }),
    )

    it.effect("put: `version` in model — library sets to 1, caller cannot override", () =>
      Effect.gen(function* () {
        mockPutItem.mockResolvedValue({})
        // `version` is stripped from inputSchema — TS would error on
        // `put({ id, title, version: 42 })`. Library writes 1 on first put.
        yield* VersionedDocEntity.put({ id: "v-1", title: "first" }).asEffect()
        const item = mockPutItem.mock.calls[0]![0].Item
        expect(item.version).toEqual({ N: "1" })
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("update: `version` in model — library auto-increments, stripped from .set()", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValue({
          Attributes: toAttributeMap({
            pk: "$myapp#v1#versioneddoc#v-2",
            sk: "$myapp#v1#versioneddoc",
            id: "v-2",
            title: "updated",
            version: 2,
            __edd_e__: "VersionedDoc",
          }),
        })
        yield* VersionedDocEntity.update({ id: "v-2" })
          .pipe(Entity.set({ title: "updated" }))
          .asEffect()
        const call = mockUpdateItem.mock.calls[0]![0]
        // UpdateExpression contains the version-increment clause
        expect(call.UpdateExpression).toContain("+ :vinc")
      }).pipe(Effect.provide(TestLayer)),
    )

    // Regression for v1.3.0: retain-path `update` was marshalling domain
    // DateTime.Utc values (from decoded updates + user-supplied colliding
    // `updatedAt`) as DynamoDB Maps via `convertClassInstanceToMap`, because
    // the path never called `serializeDateFields` on the merged `newItem`
    // before `toAttributeMap`. Subsequent reads then failed with
    // `deserializeDateFromDynamo: expected string for DateTime.Utc/string, got object`.
    class RetainDoc extends Schema.Class<RetainDoc>("RetainDoc")({
      id: Schema.String,
      title: Schema.String,
      occurredAt: Schema.DateTimeUtcFromString,
      updatedAt: Schema.DateTimeUtcFromString,
    }) {}

    const RetainDocEntity = withConfig(
      Entity.make({
        model: RetainDoc,
        entityType: "RetainDoc",
        primaryKey: {
          pk: { field: "pk", composite: ["id"] },
          sk: { field: "sk", composite: [] },
        },
        timestamps: true,
        versioned: { retain: true },
      }),
    )

    it.effect("update (retain): domain date updates serialize to ISO strings, not Maps", () =>
      Effect.gen(function* () {
        // getItem returns the current state (library reads before transact-write in retain path).
        mockGetItem.mockResolvedValueOnce({
          Item: toAttributeMap({
            pk: "$myapp#v1#retaindoc#r-1",
            sk: "$myapp#v1#retaindoc",
            id: "r-1",
            title: "before",
            occurredAt: "2024-01-01T00:00:00.000Z",
            createdAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-01-01T00:00:00.000Z",
            __edd_e__: "RetainDoc",
            version: 1,
          }),
        })
        mockTransactWriteItems.mockResolvedValueOnce({})
        const newOccurred = DateTime.makeUnsafe("2024-06-15T00:00:00.000Z")
        const pinnedUpdatedAt = DateTime.makeUnsafe("2024-06-15T12:00:00.000Z")
        yield* RetainDocEntity.update({ id: "r-1" })
          .pipe(Entity.set({ occurredAt: newOccurred, updatedAt: pinnedUpdatedAt }))
          .asEffect()

        const putItem = updateSets(
          mockTransactWriteItems.mock.calls[0]![0].TransactItems[0].Update,
        ) as any
        // Neither field should be serialized as a DynamoDB Map (`M`).
        expect(putItem.occurredAt).toEqual({ S: "2024-06-15T00:00:00.000Z" })
        expect(putItem.updatedAt).toEqual({ S: "2024-06-15T12:00:00.000Z" })
        // Sanity: the old `M` shape would have these keys; confirm absence.
        expect(putItem.occurredAt.M).toBeUndefined()
        expect(putItem.updatedAt.M).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect(
      "update (retain): library-generated updatedAt is a storage primitive, not a Map",
      () =>
        Effect.gen(function* () {
          mockGetItem.mockResolvedValueOnce({
            Item: toAttributeMap({
              pk: "$myapp#v1#retaindoc#r-2",
              sk: "$myapp#v1#retaindoc",
              id: "r-2",
              title: "before",
              occurredAt: "2024-01-01T00:00:00.000Z",
              createdAt: "2024-01-01T00:00:00.000Z",
              updatedAt: "2024-01-01T00:00:00.000Z",
              __edd_e__: "RetainDoc",
              version: 1,
            }),
          })
          mockTransactWriteItems.mockResolvedValueOnce({})
          // No user-supplied updatedAt — library must generate.
          yield* RetainDocEntity.update({ id: "r-2" })
            .pipe(Entity.set({ title: "after" }))
            .asEffect()
          const putItem = updateSets(
            mockTransactWriteItems.mock.calls[0]![0].TransactItems[0].Update,
          ) as any
          expect(typeof putItem.updatedAt.S).toBe("string")
          expect(putItem.updatedAt.M).toBeUndefined()
        }).pipe(Effect.provide(TestLayer)),
    )
  })

  // -------------------------------------------------------------------------
  // delete().condition() must reach DynamoDB on EVERY delete path.
  //
  // The compiled condition used to be attached only in the simple-DeleteItem
  // branch: on soft-delete and unique-constraint entities the guard was built
  // and then dropped, and the delete proceeded unconditionally. These tests
  // assert the ConditionExpression is present in the emitted command for each
  // path, so a future branch cannot silently regress.
  // -------------------------------------------------------------------------

  describe("delete().condition() reaches the emitted command on every path", () => {
    const primaryKey = {
      pk: { field: "pk", composite: ["userId"] as const },
      sk: { field: "sk", composite: [] as const },
    }

    const storedUser = () =>
      toAttributeMap({
        pk: "$myapp#v1#user#u-1",
        sk: "$myapp#v1#user",
        userId: "u-1",
        email: "alice@test.com",
        displayName: "Alice",
        role: "admin",
        __edd_e__: "User",
      })

    // A top-level OR in the caller's condition never escapes the library's own
    // guard: it is parenthesised beside it (#133).
    const either = (t: any, { or, eq }: any) => or(eq(t.role, "admin"), eq(t.role, "member"))

    it.effect("a guarded delete keeps an OR condition inside its parentheses", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValue({ Item: storedUser() })
        mockTransactWriteItems.mockResolvedValueOnce({})
        const Unique = withConfig(
          Entity.make({
            model: User,
            entityType: "OrDelUser",
            primaryKey,
            unique: { email: ["email"] },
          }),
        )
        yield* Unique.delete({ userId: "u-1" }).pipe(Unique.condition(either)).asEffect()
        const main = mockTransactWriteItems.mock.calls[0]![0].TransactItems[0].Delete
        expect(main.ConditionExpression).toMatch(/^.+ AND \(.+ OR .+\)$/)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("a versioned update keeps an OR condition inside its parentheses", () =>
      Effect.gen(function* () {
        mockUpdateItem.mockResolvedValueOnce({
          Attributes: { ...storedUser(), version: { N: "2" } },
        })
        const Versioned = withConfig(
          Entity.make({ model: User, entityType: "OrUpdUser", primaryKey, versioned: true }),
        )
        yield* Versioned.update({ userId: "u-1" })
          .pipe(
            Entity.set({ displayName: "B" }),
            Entity.expectedVersion(1),
            Versioned.condition(either),
          )
          .asEffect()
          .pipe(Effect.ignore)
        const expression = mockUpdateItem.mock.calls[0]![0].ConditionExpression as string
        // The caller's condition, whole, as one parenthesised conjunct.
        expect(expression).toContain("AND ((#")
        expect(expression).toMatch(/AND \(\(#[^)]+\) OR \(#[^)]+\)\)/)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("a guarded put keeps an OR condition inside its parentheses", () =>
      Effect.gen(function* () {
        mockTransactWriteItems.mockResolvedValueOnce({})
        const Unique = withConfig(
          Entity.make({
            model: User,
            entityType: "OrPutUser",
            primaryKey,
            unique: { email: ["email"] },
          }),
        )
        yield* Unique.put({
          userId: "u-1",
          email: "alice@test.com",
          displayName: "Alice",
          role: "admin",
        })
          .pipe(Unique.condition(either))
          .asEffect()
        const main = mockTransactWriteItems.mock.calls[0]![0].TransactItems[0].Put
        expect(main.ConditionExpression).toMatch(/^.+ AND \(.+ OR .+\)$/)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("simple delete — ConditionExpression on the DeleteItem", () =>
      Effect.gen(function* () {
        mockDeleteItem.mockResolvedValueOnce({})
        const Plain = withConfig(Entity.make({ model: User, entityType: "PlainUser", primaryKey }))

        yield* Plain.delete({ userId: "u-1" })
          .pipe(Plain.condition({ role: "member" }))
          .asEffect()

        const call = mockDeleteItem.mock.calls[0]![0]
        expect(call.ConditionExpression).toBeDefined()
        expect(Object.values(call.ExpressionAttributeNames)).toContain("role")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("soft delete — ConditionExpression on the current-item Delete", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({ Item: storedUser() })
        mockTransactWriteItems.mockResolvedValueOnce({})
        const Soft = withConfig(
          Entity.make({
            model: User,
            entityType: "SoftUser",
            primaryKey,
            softDelete: true,
          }),
        )

        yield* Soft.delete({ userId: "u-1" })
          .pipe(Soft.condition({ role: "member" }))
          .asEffect()

        const items = mockTransactWriteItems.mock.calls[0]![0].TransactItems as Array<any>
        // Index 0 is the current-item Delete; it carries the guard. The
        // tombstone Put must stay unconditional so index-0 attribution holds.
        expect(items[0].Delete.ConditionExpression).toBeDefined()
        expect(Object.values(items[0].Delete.ExpressionAttributeNames)).toContain("role")
        expect(items[1].Put.ConditionExpression).toBeUndefined()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("unique-constraint delete — ConditionExpression on the entity Delete", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({ Item: storedUser() })
        mockTransactWriteItems.mockResolvedValueOnce({})
        const Unique = withConfig(
          Entity.make({
            model: User,
            entityType: "UniqueDelUser",
            primaryKey,
            unique: { email: ["email"] },
          }),
        )

        yield* Unique.delete({ userId: "u-1" })
          .pipe(Unique.condition({ role: "member" }))
          .asEffect()

        const items = mockTransactWriteItems.mock.calls[0]![0].TransactItems as Array<any>
        expect(items[0].Delete.ConditionExpression).toBeDefined()
        expect(Object.values(items[0].Delete.ExpressionAttributeNames)).toContain("role")
        // The sentinel release is conditioned only on the item still owning it
        // (#133) — the user's condition stays on index 0 alone.
        expect(items[1].Delete.ConditionExpression).toBe("#epk = :epk AND #esk = :esk")
        expect(Object.values(items[1].Delete.ExpressionAttributeNames)).not.toContain("role")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("no condition supplied — no ConditionExpression is invented", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({ Item: storedUser() })
        mockTransactWriteItems.mockResolvedValueOnce({})
        const Soft = withConfig(
          Entity.make({
            model: User,
            entityType: "SoftUserNoCond",
            primaryKey,
            softDelete: true,
          }),
        )

        yield* Soft.delete({ userId: "u-1" }).asEffect()

        // Only the library's own guard (#133): the tombstone copies the item
        // read, so the delete requires it unchanged — no user condition.
        const items = mockTransactWriteItems.mock.calls[0]![0].TransactItems as Array<any>
        expect(items[0].Delete.ConditionExpression).toMatch(
          /^attribute_exists\(#dpk\)( AND #dg\d+ = :dg\d+| AND attribute_not_exists\(#dg\d+\))+$/,
        )
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("soft delete — index-0 cancellation maps to ConditionalCheckFailed", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({ Item: storedUser() })
        const txError = new Error("TransactionCanceledException")
        ;(txError as any).name = "TransactionCanceledException"
        ;(txError as any).CancellationReasons = [
          // ALL_OLD: the item, unchanged — so the user's condition rejected it.
          { Code: "ConditionalCheckFailed", Item: storedUser() },
          { Code: "None" },
        ]
        mockTransactWriteItems.mockRejectedValueOnce(txError)

        const Soft = withConfig(
          Entity.make({
            model: User,
            entityType: "SoftUserFail",
            primaryKey,
            softDelete: true,
          }),
        )

        const error = yield* Soft.delete({ userId: "u-1" })
          .pipe(Soft.condition({ role: "member" }))
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ConditionalCheckFailed")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("unique delete — index-0 cancellation maps to ConditionalCheckFailed", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({ Item: storedUser() })
        const txError = new Error("TransactionCanceledException")
        ;(txError as any).name = "TransactionCanceledException"
        ;(txError as any).CancellationReasons = [
          // ALL_OLD: the item, unchanged — so the user's condition rejected it.
          { Code: "ConditionalCheckFailed", Item: storedUser() },
          { Code: "None" },
        ]
        mockTransactWriteItems.mockRejectedValueOnce(txError)

        const Unique = withConfig(
          Entity.make({
            model: User,
            entityType: "UniqueDelUserFail",
            primaryKey,
            unique: { email: ["email"] },
          }),
        )

        const error = yield* Unique.delete({ userId: "u-1" })
          .pipe(Unique.condition({ role: "member" }))
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ConditionalCheckFailed")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("a cancellation NOT at index 0 is never the user's condition", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({ Item: storedUser() })
        const txError = new Error("TransactionCanceledException")
        ;(txError as any).name = "TransactionCanceledException"
        ;(txError as any).CancellationReasons = [
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
        ]
        mockTransactWriteItems.mockRejectedValueOnce(txError)

        const Unique = withConfig(
          Entity.make({
            model: User,
            entityType: "UniqueDelUserOther",
            primaryKey,
            unique: { email: ["email"] },
          }),
        )

        const error = yield* Unique.delete({ userId: "u-1" })
          .pipe(Unique.condition({ role: "member" }))
          .asEffect()
          .pipe(Effect.flip)
        // Index 1 is the sentinel release: its reservation changed hands (#133).
        expect(error._tag).toBe("ConcurrentModification")
        expect((error as any).attributes).toEqual(["email"])
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("purge() refuses a condition instead of dropping it", () =>
      Effect.gen(function* () {
        const Plain = withConfig(Entity.make({ model: User, entityType: "PurgeUser", primaryKey }))

        const error = yield* Plain.purge({ userId: "u-1" })
          .pipe(Plain.condition({ role: "member" }))
          .asEffect()
          .pipe(Effect.flip)

        expect(error._tag).toBe("ValidationError")
        expect(String((error as any).cause)).toContain("EDD-9047")
        expect(mockQuery).not.toHaveBeenCalled()
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // Sentinel ownership (#133): a write never releases a sentinel it doesn't own
  // ---------------------------------------------------------------------------

  describe("sentinel ownership", () => {
    const Owned = withConfig(
      Entity.make({
        model: User,
        entityType: "OwnedUser",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        unique: { email: ["email"] },
        versioned: true,
      }),
    )
    const SoftOwned = withConfig(
      Entity.make({
        model: User,
        entityType: "SoftOwnedUser",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        unique: { email: ["email"] },
        softDelete: true,
      }),
    )
    const stored = (entityType: string) =>
      toAttributeMap({
        userId: "u-1",
        email: "x@x.io",
        displayName: "Alice",
        role: "admin",
        version: 1,
        __edd_i__: "inc-1",
        pk: `$myapp#v1#${entityType.toLowerCase()}#u-1`,
        sk: `$myapp#v1#${entityType.toLowerCase()}`,
        __edd_e__: entityType,
      })
    /** The x@x.io sentinel belongs to `owner` (u-1 is the item written). */
    const withSentinelOwnedBy = (entityType: string, owner: string) =>
      mockGetItem.mockImplementation(async (input: any) => {
        if (String(input.Key.pk.S).includes(".email#")) {
          return {
            Item: toAttributeMap({
              pk: input.Key.pk.S,
              sk: input.Key.sk.S,
              _entity_pk: `$myapp#v1#${entityType.toLowerCase()}#userid_${owner}`,
              _entity_sk: `$myapp#v1#${entityType.toLowerCase()}`,
            }),
          }
        }
        return { Item: stored(entityType) }
      })
    const sentinelDeletes = () =>
      (mockTransactWriteItems.mock.calls[0]?.[0]?.TransactItems ?? []).filter(
        (t: any) => t.Delete !== undefined && String(t.Delete.Key.pk.S).includes(".email#"),
      )

    for (const [label, write] of [
      [
        "update",
        () =>
          Owned.update({ userId: "u-1" })
            .pipe(Entity.set({ email: "y@x.io" }))
            .asEffect(),
      ],
      [
        "put",
        () =>
          Owned.put({
            userId: "u-1",
            email: "y@x.io",
            displayName: "Alice",
            role: "admin",
          }).asEffect(),
      ],
      ["delete", () => Owned.delete({ userId: "u-1" }).asEffect()],
    ] as const) {
      it.effect(`${label} leaves a sentinel another item owns`, () =>
        Effect.gen(function* () {
          withSentinelOwnedBy("OwnedUser", "u-2")
          mockTransactWriteItems.mockResolvedValueOnce({})
          yield* write()
          expect(
            sentinelDeletes().filter((t: any) => t.Delete.Key.pk.S.includes("x@x.io")),
          ).toEqual([])
        }).pipe(Effect.provide(TestLayer)),
      )

      it.effect(`${label} releases its own sentinel only while it still owns it`, () =>
        Effect.gen(function* () {
          withSentinelOwnedBy("OwnedUser", "u-1")
          mockTransactWriteItems.mockResolvedValueOnce({})
          yield* write()
          const [release] = sentinelDeletes()
          expect(release.Delete.Key.pk.S).toContain("x@x.io")
          expect(release.Delete.ConditionExpression).toBe("#epk = :epk AND #esk = :esk")
          expect(release.Delete.ExpressionAttributeValues[":epk"]).toEqual({
            S: "$myapp#v1#owneduser#userid_u-1",
          })
        }).pipe(Effect.provide(TestLayer)),
      )
    }

    /** Cancel the first transaction at its sentinel release: the reservation changed hands. */
    const releaseRacesOnce = () =>
      mockTransactWriteItems
        .mockImplementationOnce(async (input: any) => {
          const error = new Error("TransactionCanceledException")
          ;(error as any).name = "TransactionCanceledException"
          ;(error as any).CancellationReasons = input.TransactItems.map((t: any) =>
            t.Delete !== undefined && String(t.Delete.Key.pk.S).includes(".email#")
              ? { Code: "ConditionalCheckFailed" }
              : { Code: "None" },
          )
          throw error
        })
        .mockResolvedValueOnce({})

    it.effect("an upsert whose sentinel release races is planned again, as a put is", () =>
      Effect.gen(function* () {
        const Upserted = withConfig(
          Entity.make({
            model: User,
            entityType: "UpsertOwnedUser",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            unique: { email: ["email"] },
            versioned: true,
          }),
        )
        withSentinelOwnedBy("UpsertOwnedUser", "u-1")
        releaseRacesOnce()
        const upserted = yield* Upserted.upsert({
          userId: "u-1",
          email: "y@x.io",
          displayName: "Alice",
          role: "admin",
        }).asEffect()
        expect(upserted.email).toBe("y@x.io")
        expect(mockTransactWriteItems).toHaveBeenCalledTimes(2)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("an update whose sentinel release races still fails, as before", () =>
      Effect.gen(function* () {
        withSentinelOwnedBy("OwnedUser", "u-1")
        releaseRacesOnce()
        const error = yield* Owned.update({ userId: "u-1" })
          .pipe(Entity.set({ email: "y@x.io" }))
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ConcurrentModification")
        expect(mockTransactWriteItems).toHaveBeenCalledOnce()
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("an update's new sentinel carries its constraint's TTL, as a put's does", () =>
      Effect.gen(function* () {
        const Held = withConfig(
          Entity.make({
            model: User,
            entityType: "HeldUser",
            primaryKey: {
              pk: { field: "pk", composite: ["userId"] },
              sk: { field: "sk", composite: [] },
            },
            unique: { email: { fields: ["email"], ttl: "1 hour" } },
            versioned: true,
          }),
        )
        mockGetItem.mockResolvedValueOnce({ Item: stored("HeldUser") })
        mockTransactWriteItems.mockResolvedValueOnce({})
        yield* Held.update({ userId: "u-1" })
          .pipe(Entity.set({ email: "y@x.io" }))
          .asEffect()
        const reservation = mockTransactWriteItems.mock.calls[0]![0].TransactItems.find(
          (t: any) => t.Put !== undefined,
        )
        expect(reservation.Put.Item.pk.S).toContain("y@x.io")
        expect(Number(reservation.Put.Item._ttl.N)).toBeGreaterThan(0)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("a soft delete leaves a sentinel another item owns", () =>
      Effect.gen(function* () {
        withSentinelOwnedBy("SoftOwnedUser", "u-2")
        mockTransactWriteItems.mockResolvedValueOnce({})
        yield* SoftOwned.delete({ userId: "u-1" }).asEffect()
        expect(sentinelDeletes()).toEqual([])
      }).pipe(Effect.provide(TestLayer)),
    )
  })

  // ---------------------------------------------------------------------------
  // What a guarded put / upsert reads (#133)
  // ---------------------------------------------------------------------------

  describe("guarded put and upsert reads", () => {
    const Guarded = withConfig(
      Entity.make({
        model: User,
        entityType: "GuardedUser",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        unique: { email: ["email"] },
        versioned: true,
        timestamps: true,
      }),
    )
    const Bare = withConfig(
      Entity.make({
        model: User,
        entityType: "BareUser",
        primaryKey: {
          pk: { field: "pk", composite: ["userId"] },
          sk: { field: "sk", composite: [] },
        },
        unique: { email: ["email"] },
      }),
    )
    const user = {
      userId: "u-1",
      email: "a@x.io",
      displayName: "Alice",
      role: "admin",
    } as const
    const stored = (entityType: string, extra: Record<string, unknown> = {}) =>
      toAttributeMap({
        ...user,
        pk: `$myapp#v1#${entityType.toLowerCase()}#userid_u-1`,
        sk: `$myapp#v1#${entityType.toLowerCase()}`,
        __edd_e__: entityType,
        ...extra,
      })
    const cancelled = (reasons: ReadonlyArray<Record<string, unknown>>) =>
      Object.assign(new Error("cancelled"), {
        name: "TransactionCanceledException",
        CancellationReasons: reasons,
      })

    it.effect("create reads nothing: the item must be missing anyway", () =>
      Effect.gen(function* () {
        mockTransactWriteItems.mockResolvedValueOnce({})
        const created = yield* Guarded.create(user).pipe(Entity.asRecord)
        expect(mockGetItem).not.toHaveBeenCalled()
        expect(created.version).toBe(1)
        const [main] = mockTransactWriteItems.mock.calls[0]![0].TransactItems
        expect(main.Put.ConditionExpression).toContain("attribute_not_exists(#pk)")
        expect(main.Put.Item.__edd_i__.S).toMatch(/^[0-9a-f-]{36}$/)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("an upsert of an existing unique item reads it once", () =>
      Effect.gen(function* () {
        mockGetItem.mockResolvedValueOnce({
          Item: stored("GuardedUser", { version: 1, __edd_i__: "inc-1" }),
        })
        mockUpdateItem.mockImplementationOnce(async (input: any) => ({
          Attributes: applyUpdate(stored("GuardedUser", { version: 1, __edd_i__: "inc-1" }), {
            ...input,
            ReturnValues: "ALL_NEW",
          }),
        }))
        const upserted = yield* Guarded.upsert({ ...user, displayName: "Alicia" }).asEffect()
        expect(upserted.displayName).toBe("Alicia")
        expect(mockGetItem).toHaveBeenCalledTimes(1)
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("an upsert that races every attempt fails with the concurrency error", () =>
      Effect.gen(function* () {
        // Each attempt: read missing → create collides with an item created
        // since; read present → its update finds it deleted since.
        let present = false
        mockGetItem.mockImplementation(async () => {
          present = !present
          return present ? {} : { Item: stored("BareUser") }
        })
        mockTransactWriteItems.mockRejectedValue(
          cancelled([
            { Code: "ConditionalCheckFailed", Item: stored("BareUser") },
            { Code: "None" },
          ]),
        )
        mockUpdateItem.mockRejectedValue(
          Object.assign(new Error("ccf"), { name: "ConditionalCheckFailedException" }),
        )
        const error = yield* Bare.upsert({ ...user, displayName: "Alicia" })
          .asEffect()
          .pipe(Effect.flip)
        expect(error._tag).toBe("ConcurrentModification")
      }).pipe(Effect.provide(TestLayer)),
    )

    it.effect("errors from an upsert's create name the upsert", () =>
      Effect.gen(function* () {
        // Missing: the upsert creates — under a condition DynamoDB can't take.
        // Sent as built (#144): DynamoDB rejects it, and the rejection is named.
        mockTransactWriteItems.mockRejectedValueOnce(
          awsValidationException(ddbTooManyOperators("Condition")),
        )
        const error = yield* Guarded.upsert(user)
          .pipe(
            Guarded.condition((t: any, { or, eq }: any) =>
              or(...Array.from({ length: 160 }, (_, i) => eq(t.displayName, `n${i}`))),
            ),
          )
          .asEffect()
          .pipe(Effect.flip)
        expect([error._tag, (error as any).operation]).toEqual(["ValidationError", "upsert"])
        const text = String((error as any).cause)
        expect(text).toMatch(/ConditionExpression of the item, .*: it holds \d+ operators/)
        // The caller's part (319 operators) and the guard beside it, named.
        expect(text).toContain("The .condition() alone is")
        expect(text).toContain("319 operators")
        expect(mockTransactWriteItems).toHaveBeenCalledOnce()
      }).pipe(Effect.provide(TestLayer)),
    )
  })
})
