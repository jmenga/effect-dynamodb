import { defineConfig } from "astro/config"
import starlight from "@astrojs/starlight"
import { pluginLineNumbers } from "@expressive-code/plugin-line-numbers"
import react from "@astrojs/react"
import tailwindcss from "@tailwindcss/vite"

export default defineConfig({
  site: "https://jmenga.github.io",
  base: "/effect-dynamodb",
  integrations: [
    starlight({
      title: "effect-dynamodb",
      description:
        "An Effect TS ORM for DynamoDB — Schema-driven entities, single-table design, composite keys, type-safe queries",
      favicon: "/favicon.svg",
      customCss: ["./src/styles/custom.css"],
      expressiveCode: {
        themes: ["github-light", "github-dark"],
        plugins: [pluginLineNumbers()],
        defaultProps: {
          showLineNumbers: true,
          overridesByStyle: {
            terminal: { showLineNumbers: false },
          },
        },
        styleOverrides: {
          frames: {
            frameBoxShadowCssValue: "none",
          },
        },
      },
      sidebar: [
        { label: "Introduction", slug: "" },
        { label: "Getting Started", slug: "getting-started" },
        {
          label: "Guides",
          items: [
            { label: "Modeling", slug: "guides/modeling" },
            { label: "Sparse Maps", slug: "guides/sparse-maps" },
            { label: "Packed Storage", slug: "guides/packed-storage" },
            { label: "Offloaded Storage", slug: "guides/blob-offload" },
            { label: "Indexes & Collections", slug: "guides/indexes" },
            { label: "Z-order Indexes", slug: "guides/zorder" },
            { label: "Write Sharding", slug: "guides/sharding" },
            { label: "indexPolicy — Sparse & Preserved GSIs", slug: "guides/index-policy" },
            { label: "Queries", slug: "guides/queries" },
            { label: "Sealed Cursors", slug: "guides/cursor-sealing" },
            { label: "Expressions", slug: "guides/expressions" },
            { label: "Data Integrity", slug: "guides/data-integrity" },
            { label: "Add-only Writes", slug: "guides/add-only-writes" },
            { label: "Lifecycle", slug: "guides/lifecycle" },
            { label: "Time-series", slug: "guides/timeseries" },
            { label: "Aggregates & Refs", slug: "guides/aggregates" },
            { label: "Vector Search", slug: "guides/vector-search" },
            { label: "Geospatial", slug: "guides/geospatial" },
            { label: "Workflows", slug: "guides/workflows" },
            { label: "DynamoDB Streams", slug: "guides/streams" },
            { label: "Projections from Streams", slug: "guides/projections" },
            {
              label: "Multi-source Projections & Outbox",
              slug: "guides/projections-advanced",
            },
            { label: "Change Feed outside Lambda", slug: "guides/change-feed" },
            { label: "Consumed Capacity", slug: "guides/consumed-capacity" },
            { label: "Upgrading from 1.36", slug: "guides/upgrading" },
            { label: "Testing", slug: "guides/testing" },
            { label: "Validations", slug: "guides/validations" },
            { label: "Advanced", slug: "guides/advanced" },
          ],
        },
        {
          label: "Tutorials",
          items: [
            { label: "Getting Started", slug: "tutorials/starter" },
            { label: "CRUD Operations", slug: "tutorials/crud" },
            { label: "Rich Updates", slug: "tutorials/updates" },
            { label: "Batch Operations", slug: "tutorials/batch" },
            { label: "Conditional Writes & Filters", slug: "tutorials/expressions" },
            { label: "Scan Operations", slug: "tutorials/scan" },
            { label: "Projections", slug: "tutorials/projections" },
            { label: "Unique Constraints", slug: "tutorials/unique-constraints" },
            { label: "Blog Platform", slug: "tutorials/blog" },
            { label: "Shopping Mall", slug: "tutorials/shopping-mall" },
            { label: "Human Resources", slug: "tutorials/human-resources" },
            { label: "Task Manager", slug: "tutorials/task-manager" },
            { label: "Library System", slug: "tutorials/library-system" },
            { label: "Version Control", slug: "tutorials/version-control" },
            { label: "Cricket Match Manager", slug: "tutorials/gamemanager" },
            { label: "Event Sourcing", slug: "tutorials/event-sourcing" },
          ],
        },
        {
          label: "Reference",
          items: [
            { label: "API Reference", slug: "reference/api-reference" },
            { label: "FAQ & Troubleshooting", slug: "reference/faq" },
            {
              label: "Migration from ElectroDB",
              slug: "reference/migration-from-electrodb",
            },
            {
              label: "ElectroDB Comparison",
              slug: "reference/electrodb-comparison",
            },
          ],
        },
        { label: "Playground", slug: "playground" },
      ],
    }),
    react(),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
})
