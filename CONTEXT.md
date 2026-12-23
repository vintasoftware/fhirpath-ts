# fhirpath-ts

A FHIRPath engine for TypeScript whose expressions are typed at compile time and
checked statically, plus the DTO layer that reads FHIR resources through those
expressions.

## Language

### Reading resources

**Root**:
The FHIR type a DTO, view, or expression navigates from.
_Avoid_: resource type (a root may be a datatype), context type

**Input**:
The value handed to a projection. For a resource root it carries that root's
`resourceType`; for a datatype root it is any object.
_Avoid_: subject, source, payload

**Projection**:
Reading an input through a DTO or view into one row per resource.
_Avoid_: mapping, hydrating, constructing, building

**Typed value**:
A value an evaluation reads or returns that keeps its FHIR type, its primitive
metadata, and its ancestry. Typed values can be the input of a later evaluation.
_Avoid_: node, wrapped value, boxed value

**Ancestry**:
The chain of parents, element names, and indexes from a typed value up to the
value it was read from.
_Avoid_: path (a FHIRPath expression), provenance, lineage

**Attached / unattached**:
A typed value is attached when its ancestry reaches the resource it came from,
and unattached when it was typed on its own.

**Element context**:
Typed values used as an evaluation's input, so `$this` and `%context` are those
values instead of a whole resource. The environment can bind `%context`,
`%resource`, or `%rootResource` to other values, typed or not.
_Avoid_: base, focus resource, sub-context

**Owning resource**:
The nearest resource in a typed value's ancestry, which `%resource` refers to.
`%rootResource` is the container of a contained owning resource, and otherwise
the owning resource itself. A JSON resource owns itself, and JSON of an element
has no owning resource.
_Avoid_: parent resource, root (a different term)

**Writing to an element**:
Turning a typed value into the FHIR JSON of an element of a known type, checked
against that type's format and range. It is the reverse of typing JSON.
_Avoid_: unwrapping (the target-less conversion `evaluate()` does), serializing

**Defining engine**:
The engine a DTO or view was defined on. A DTO projects on it, or on an engine
derived from it.

### DTOs

**DTO**:
A class defined on an engine whose fields are columns over one root. It can be
projected and registered, so its columns are also callable as functions.
_Avoid_: model, entity, record, view model

**View**:
A DTO that can only be projected. A view's columns may convert values; a DTO's
may not.
_Avoid_: projection class, read model

**Column**:
A field of a DTO or view that holds one FHIRPath expression over the root.
_Avoid_: field (the TypeScript term), property, attribute

**Criteria**:
A column whose value is one boolean, where an empty result counts as `false`.
_Avoid_: flag, predicate column, test column

**Required column**:
A column on a singular path that the input must carry, so its value is never
`undefined`. The requirement is on the input, not a check at read time.
_Avoid_: mandatory, non-null, non-optional, asserted column

**Base**:
A DTO whose root is an ancestor of another DTO's root and whose columns that DTO
inherits. A DTO takes a DTO as base; a view takes a DTO or a view.
_Avoid_: mixin, parent view, column set, trait

**Registering**:
Deriving a new engine on which expressions can call a DTO's columns as
functions. Registering never changes the engine it derives from.
_Avoid_: installing, mounting, extending the engine

### Checking expressions

**Data-independent error**:
A static error that is wrong whatever the data: the part of the expression it
marks throws whenever it runs, or is always empty, such as an unknown element
or a wrong argument count. Other errors depend on the data the expression reads.
_Avoid_: definite diagnostic, blocking, fatal, certain error

### Searching

**x-fhir-query**:
A FHIR search string with embedded expressions, whose results are put into the
string before the search runs.
_Avoid_: query template, FHIR query (the search itself)

**Embedded expression**:
A FHIRPath expression written between `{{` and `}}` in an x-fhir-query.
_Avoid_: placeholder, template variable, token (a FHIR search parameter type)

**Search form**:
The text a typed value takes as a FHIR search parameter value, such as
`system|code` for a Coding. Separators inside a value are escaped, so they
stay data. A value whose type has no search form cannot be put in an
x-fhir-query.
_Avoid_: search token, stringified value
