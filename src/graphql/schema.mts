import { GraphQLNonNull, GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql'

import { createRefreshMutation, type RefreshDeps } from './mutations/refresh.mts'

/**
 * The whole API of this service: one mutation, and the one query a GraphQL schema cannot go without. A refresh is a
 * state change (it consumes a token and mints two), so it is a mutation, and Apollo Server refuses a mutation over GET.
 */
export function createSchema(deps: RefreshDeps): GraphQLSchema {
  return new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'QueriesApi',
      fields: {
        ping: { description: 'Answers pong. Needs no cookie.', type: new GraphQLNonNull(GraphQLString), resolve: () => 'pong' }
      }
    }),
    mutation: new GraphQLObjectType({
      name: 'MutationsApi',
      fields: { refresh: createRefreshMutation(deps) }
    })
  })
}
