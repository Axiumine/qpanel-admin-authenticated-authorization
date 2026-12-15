import { type ASTVisitor, GraphQLError, Kind, type SelectionSetNode, type ValidationContext } from 'graphql'

/** How deep a fragment may lead into another before the walk stops and the operation is refused. */
const MAX_FRAGMENT_DEPTH = 10

/**
 * A validation rule: an operation has **one root field**, aliases and fragments counted.
 *
 * ⚠️ **Why**: an alias runs the same field again, so `{ a: refresh b: refresh … }` with a thousand aliases is a thousand runs of one
 * mutation inside one request, and a thousand times its Redis and PostgreSQL work, past every per-request limit. The SPA sends one
 * root field per operation, and so does every client this service has. The root fields of the operation are counted through inline
 * fragments and fragment spreads (each spread counts again where it is spread); a spread chain that is deeper than it should be, or
 * cyclic, is refused as well, which is also what keeps the walk short.
 *
 * The message is fixed and names nothing of the document.
 */
export function singleRootField(context: ValidationContext): ASTVisitor {
  function countRootFields(selectionSet: SelectionSetNode, depth: number): number {
    if (depth > MAX_FRAGMENT_DEPTH) return Number.POSITIVE_INFINITY

    return selectionSet.selections.reduce((total, selection) => {
      if (selection.kind === Kind.FIELD) return total + 1

      if (selection.kind === Kind.INLINE_FRAGMENT) return total + countRootFields(selection.selectionSet, depth + 1)

      const fragment = context.getFragment(selection.name.value)

      return fragment ? total + countRootFields(fragment.selectionSet, depth + 1) : total
    }, 0)
  }

  return {
    OperationDefinition(operation) {
      if (countRootFields(operation.selectionSet, 0) > 1) {
        context.reportError(new GraphQLError('An operation has one root field.', { nodes: operation }))
      }
    }
  }
}
