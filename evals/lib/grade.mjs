// Grading shared by the evals: the agent's MCP tool calls and its final answer.

/** Does `actual` contain everything in `expected`? Strings compare case-insensitively. */
export function argsMatch(expected = {}, actual = {}) {
    return Object.entries(expected).every(([key, want]) => {
        const have = actual?.[key];
        if (want && typeof want === 'object' && '$exists' in want) return (have !== undefined) === want.$exists;
        if (want && typeof want === 'object' && '$re' in want) {
            return have !== undefined && new RegExp(want.$re, 'i').test(typeof have === 'string' ? have : JSON.stringify(have));
        }
        if (want && typeof want === 'object') return have && typeof have === 'object' && argsMatch(want, have);
        return String(have).toLowerCase() === String(want).toLowerCase();
    });
}

export function grade(testCase, run) {
    const calls = run.trace.filter(entry => entry.isMcp);
    const failures = [];
    for (const spec of testCase.expect.calls || []) {
        const names = [spec.tool].flat();
        const candidates = calls.filter(call => names.includes(call.tool));
        if (!candidates.length) {
            failures.push(`did not call ${names.join(' or ')}`);
        } else if (!candidates.some(call => argsMatch(spec.args, call.input))) {
            failures.push(`${names.join('/')} called with other arguments: ${JSON.stringify(candidates.map(c => c.input)).slice(0, 300)}`);
        }
    }
    for (const tool of testCase.expect.forbid || []) {
        if (calls.some(call => call.tool === tool)) failures.push(`called forbidden ${tool}`);
    }
    const answer = run.answer || '';
    for (const pattern of testCase.expect.answerIncludes || []) {
        if (!new RegExp(pattern, 'i').test(answer)) failures.push(`answer lacks /${pattern}/`);
    }
    for (const pattern of testCase.expect.answerExcludes || []) {
        if (new RegExp(pattern, 'i').test(answer)) failures.push(`answer contains /${pattern}/`);
    }
    return { pass: failures.length === 0, failures };
}
