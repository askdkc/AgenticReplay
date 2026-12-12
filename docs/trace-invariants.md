# Trace invariants and regression evidence

These arguments cover the ordered event model, immutable directory snapshots and a single writer per run. They assume exact integer sequence numbers, ordinary JSON values, successful writes or successful rollback to the previous offset, and no concurrent external edits. A digest binds bytes to a supplied manifest. It cannot authenticate that manifest. The proofs below are mathematical arguments about this model. The tests check bounded instances against the implementation.

## Accepted event prefixes

Let S denote a start, E an end and X any other event. The writer permits standalone fragments. Its language of accepted prefixes is X* ∪ SX*(ε ∪ E). The table shows the next state on success. Rejections leave the state unchanged.

| Prefix | S | X | E |
| --- | --- | --- | --- |
| Empty | Open | Fragment | Reject |
| Fragment | Reject | Fragment | Reject |
| Open | Reject | Open | Ended |
| Ended | Reject | Reject | Reject |

Initially the file is empty and the counter is zero. Suppose the accepted prefix has length n and its sequence is [0,n). The queue checks the table and every cause c against 0 ≤ c < n after the preceding write settles. An accepted event receives n and advances the counter once. A rejection leaves [0,n) intact. Induction proves density and the prefix language for every finite history. Recovery checks each stored position and applies the same transition. Edges strictly increase in sequence, so a cycle would imply n < n. Closing drains the existing queue and bars new appends. A sealed fragment alone cannot prove host completion.

**Counterexamples.** Two concurrent starts can both see an empty prefix if checked before queuing. A first event naming cause 0 has a cycle even though its sequence is dense. The writer tests enumerate all 27 length-three bracket histories, invalid cause boundaries, both shutdown orders and 24 rotation and restart combinations. Recovery tests inject partial writes and publication failures.

## Segment identity

For k nonempty segments with starts s₀ = 0 < … < sₖ₋₁ and sentinel sₖ = n, segment i occupies [sᵢ,sᵢ₊₁). Adjacent endpoints coincide and the sum of lengths telescopes to n. A rotation appends the current count to the starts. Only a successful next event makes the new interval nonempty. An empty final file can be reused after a crash. Sealing it as a further segment is forbidden.

Streaming updates in file order hash exactly the concatenated byte string, independently of read chunk boundaries. Splitting the same three lines as 1+2 or 2+1 leaves the root unchanged. Shifting just the declared ranges also leaves all file digests unchanged. This explains the separate checks on order, membership, lengths, file digests and line counts. Byte verification alone cannot prove that every line is a valid event. The reader reports parse errors separately.

## Lookup and graph inference

Filtering a stable ordered list by a predicate on names leaves the relative order of every surviving pair unchanged. Filtering before opening manifests therefore returns the same first match if the directory and manifest facts remain fixed. Batches preserve enumeration order, including ties. The selector tests use legacy and titled copies with missing manifests.

In sequence order, each turn bucket holds exactly the calls already encountered in that turn. For an effect in turn t the eligible set is partitioned into matching earlier calls in t and t−1. If the first set is nonempty it is the nearest set. Otherwise the second is. A second match in the selected set proves nonuniqueness, so returning no edge is final. The graph tests check 625 assignments against a full candidate search. Many calls and effects in one turn can still require quadratic substring work.

## Retention

Let K be the directories protected by age or rank. Iteratively add every directory whose run ID is a parent named by a member of K. The implementation processes each retained directory once. It removes each matching candidate bucket when visited. Each addition is justified by a path from the initial K, and each surviving parent reference is processed before termination. This proves the least parent-closed superset in linear map operations, including cycles and duplicate IDs. The GC tests cover all 27 parent functions on three runs with one protected root.

Two directories can share an ID. Marking deletion by ID alone let an older copy override the keep floor. A missing or truncated segment can also hide the only reference to a blob. Orphan collection now requires a sealed log, a consistent file set and a matching digest of the bytes scanned. This protection concerns orphan collection. Explicit retention can still remove an entire run.

## Historical regression map

| Changes | Executable property |
| --- | --- |
| a4b5272, 335e458, 7cd8c7a | Writer transitions, recovery, segment extents, all 999,999 canonical segment names |
| 14a9ba4, 7bdef90 | Lookup agrees with listing. A damaged segment in any position leaves the local copy intact on forced pull |
| cb76386, 9bb4f81, e890955 | Gateway rows preserve order and timestamp precedence across three units |
| 476a94e, 6f3e623, eb85896, 1e19fc8 | Every tested invisible split is masked in both output destinations across deferred flushes |
| 6aee4fd, 333e352, 994cb1e | Escaped JSON remains parseable and removal counts survive inline and blob storage |
| 4ecad34, 783bbcd, 0e68552, 55973a5, c9473ad | Reused tool IDs link to persisted attempts across 24 permutations |
| b78c8c8, 0ebb7a0, f3b5e9b | Interrupted responses preserve prefixes and WebSocket correlation loss stays visible |
| 217ea5b, e180adf | Diagnostic counts coalesce per phase. A possible send prevents retry |
| afd3a80, 17ba556 | Malformed timing cannot stop later frames. All four diagnostic bindings must match before HTML export |

The map covers selected behavior from history. Package installation, platform-specific permissions, live transport behavior and removed replay paths need separate evidence. A commit subject beginning with “fix” is neither a complete inventory of defects nor a count of distinct bugs.

## Reproduction

Run `npm run build` followed by `node scripts/bench-trace.mjs` on each revision with the same benchmark script. The script warms each case once and reports the median of seven samples. Its synthetic graph has one tool call and one file change per turn. The optional `--local` loads local traces into memory for read-only comparisons. The writer cases time creation, 1,500 sequential notes and sealing. No benchmark sets a CI time threshold.
