import { GraphQLError } from 'graphql'
import { describe, expect, it } from 'vitest'

import { errorBody, errorStatus } from '../../src/httpErrors.mts'

const thrown = (status: unknown, description?: string) =>
  new GraphQLError('Method Not Allowed', {
    extensions: { http: { status }, ...(description === undefined ? {} : { description }) }
  })

describe('errorStatus', () => {
  it.each([400, 405, 413, 498, 599])('keeps %i, from a Koa error and from a GraphQLError', (status) => {
    expect(errorStatus({ status })).toBe(status)
    expect(errorStatus(thrown(status))).toBe(status)
  })

  it.each([399, 600, 200, 450.5, '404', undefined])('answers 500 for a status of %s', (status) => {
    expect(errorStatus({ status })).toBe(500)
    expect(errorStatus(thrown(status))).toBe(500)
  })

  it.each([undefined, null, new Error('boom'), 'boom'])('answers 500 for %s', (value) => {
    expect(errorStatus(value)).toBe(500)
  })

  it('answers 500 for a GraphQLError without an http extension, whatever a status property says', () => {
    expect(errorStatus(Object.assign(new GraphQLError('boom'), { status: 404 }))).toBe(500)
  })
})

describe('errorBody', () => {
  it('answers the words of a GraphQLError', () => {
    expect(errorBody(thrown(405, 'Use POST.'))).toStrictEqual({ message: 'Method Not Allowed', description: 'Use POST.' })
  })

  it('answers an empty description when a GraphQLError has none', () => {
    expect(errorBody(thrown(405))).toStrictEqual({ message: 'Method Not Allowed', description: '' })
  })

  it.each([
    [Object.assign(new Error('request entity too large: hunter2'), { status: 413 }), 'Payload Too Large'],
    [new Error('connect ECONNREFUSED hunter2'), 'Internal Server Error'],
    [{ status: 599, message: 'hunter2' }, 'Internal Server Error']
  ])('answers the name of the status and nothing of %s', (error, message) => {
    expect(errorBody(error)).toStrictEqual({ message })
  })
})
