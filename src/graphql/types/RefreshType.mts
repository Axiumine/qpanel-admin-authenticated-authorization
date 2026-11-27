import { GraphQLBoolean, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql'

/**
 * What `refresh` answers. `accessToken` is the **bare** uuid: the SPA keeps it in memory and sends it as
 * `Authorization: Bearer access:<uuid>`. The new refresh token is never in the body: it travels in the cookie.
 */
export const RefreshType = new GraphQLObjectType({
  name: 'RefreshType',
  fields: () => ({
    status: { type: new GraphQLNonNull(GraphQLBoolean) },
    accessToken: { type: new GraphQLNonNull(GraphQLString) }
  })
})
