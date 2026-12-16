import { buildSchema, parse, validate } from 'graphql'
import { describe, expect, it } from 'vitest'

import { singleRootField } from '../../src/graphql/singleRootField.mts'

const schema = buildSchema(/* GraphQL */ `
  type Query {
    a: String
    b: String
  }

  type Mutation {
    change: Boolean
    other: Boolean
  }
`)

const errorsOf = (query: string): string[] => validate(schema, parse(query), [singleRootField]).map((error) => error.message)

const ONE = 'An operation has one root field.'

/** `{ ...F0 } fragment F0 on Query { ...F1 } … fragment F<length> on Query { a }`: a chain of `length` fragments that leads to one field. */
function chain(length: number): string {
  const spreads = Array.from({ length }, (_, i) => `fragment F${i} on Query { ...F${i + 1} }`)

  return `{ ...F0 } ${spreads.join(' ')} fragment F${length} on Query { a }`
}

/** `{ ... { ... { a } } }`: `levels` inline fragments, one inside the other, that lead to one field. */
function nested(levels: number): string {
  return `{ ${'... { '.repeat(levels)}a${' }'.repeat(levels)} }`
}

describe('singleRootField', () => {
  it.each([
    ['a field', '{ a }'],
    ['a field with an alias', '{ x: a }'],
    ['a mutation', 'mutation { change }'],
    ['a named query', 'query Q { a }'],
    ['an inline fragment that holds one field', '{ ... on Query { a } }'],
    ['a fragment that holds one field', '{ ...F } fragment F on Query { a }'],
    ['an inline fragment in an inline fragment', '{ ... { ... on Query { a } } }'],
    ['a fragment that leads to a fragment', '{ ...F } fragment F on Query { ...G } fragment G on Query { a }'],
    ['several operations of one field each', 'query A { a } query B { b } mutation C { change }'],
    ['a spread of a fragment that is not defined, which another rule refuses', '{ ...Nope }']
  ])('has nothing to say of %s', (_label, query) => {
    expect(errorsOf(query).filter((message) => message === ONE)).toEqual([])
  })

  it.each([
    ['two fields', '{ a b }'],
    ['the same field twice', '{ a a }'],
    ['one field under two aliases', '{ x: a y: a }'],
    ['a thousand aliases', `{ ${Array.from({ length: 1000 }, (_, i) => `a${i}: a`).join(' ')} }`],
    ['two mutations', 'mutation { change other }'],
    ['one mutation under two aliases', 'mutation { x: change y: change }'],
    ['a field and an inline fragment with a field', '{ a ... on Query { b } }'],
    ['two fields in an inline fragment', '{ ... on Query { a b } }'],
    ['an inline fragment in an inline fragment, with a field beside it', '{ b ... { ... on Query { a } } }'],
    ['two fields in a fragment', '{ ...F } fragment F on Query { a b }'],
    ['a field and a fragment', '{ a ...F } fragment F on Query { b }'],
    ['a fragment spread twice', '{ ...F ...F } fragment F on Query { a }'],
    ['two fragments', '{ ...F ...G } fragment F on Query { a } fragment G on Query { b }'],
    [
      'a field in a fragment of a fragment, and one beside it',
      '{ ...F a } fragment F on Query { ...G } fragment G on Query { b }'
    ]
  ])('refuses %s, once', (_label, query) => {
    expect(errorsOf(query).filter((message) => message === ONE)).toEqual([ONE])
  })

  it('judges each operation of a document on its own, and names the refused one only through its node', () => {
    const errors = validate(schema, parse('query A { a } query B { a b } query C { a }'), [singleRootField])

    expect(errors).toHaveLength(1)
    expect(errors[0]?.nodes?.map((node) => (node as { name?: { value: string } }).name?.value)).toEqual(['B'])
  })

  it('says the same thing for every refusal, and quotes nothing of the document', () => {
    expect(errorsOf('{ secretA secretB }').filter((message) => message === ONE)).toEqual([ONE])
    expect(errorsOf('mutation M { change other }').filter((message) => message === ONE)).toEqual([ONE])
  })

  it('walks a chain of fragments ten levels deep, counting the operation itself as the first, and refuses one that goes further', () => {
    expect(errorsOf(chain(8))).toEqual([])
    expect(errorsOf(chain(9))).toEqual([])
    expect(errorsOf(chain(10))).toEqual([ONE])
    expect(errorsOf(chain(11))).toEqual([ONE])
    expect(errorsOf(chain(40))).toEqual([ONE])
  })

  it('walks inline fragments ten levels deep, one inside the other, and refuses ones that go further', () => {
    expect(errorsOf(nested(9))).toEqual([])
    expect(errorsOf(nested(10))).toEqual([])
    expect(errorsOf(nested(11))).toEqual([ONE])
    expect(errorsOf(nested(40))).toEqual([ONE])
  })

  it('refuses a fragment that spreads itself, without looping', () => {
    const messages = errorsOf('{ ...A } fragment A on Query { ...A }')

    expect(messages).toContain(ONE)
  })

  it('refuses fragments that multiply into more fields than anyone can write, without walking them all', () => {
    const levels = 22
    const fragments = Array.from({ length: levels }, (_, i) => `fragment F${i} on Query { ...F${i + 1} ...F${i + 1} }`)
    const document = `{ ...F0 } ${fragments.join(' ')} fragment F${levels} on Query { a }`

    expect(errorsOf(document)).toEqual([ONE])
  })
})
