import pg from 'pg'
import type { TestProject } from 'vitest/node'

// Creates a fresh test database next to DATABASE_URL for every test run.
const baseUrl = process.env.DATABASE_URL ?? 'postgres://chadder:chadder@localhost:5432/chadder'
const testDbName = 'chadder_test'

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string
  }
}

async function recreate(): Promise<void> {
  const client = new pg.Client({ connectionString: baseUrl })
  await client.connect()
  await client.query(`drop database if exists ${testDbName} with (force)`)
  await client.query(`create database ${testDbName}`)
  await client.end()
}

export default async function setup(project: TestProject) {
  await recreate()
  const url = new URL(baseUrl)
  url.pathname = `/${testDbName}`
  project.provide('databaseUrl', url.toString())
}
