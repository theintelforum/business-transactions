

function withFunctionError(functionName, error) {
    const message = error instanceof Error ? error.message : String(error);
    const contextualError = new Error(`[${functionName}] ${message}`);
    contextualError.cause = error;
    return contextualError;
}

module.exports = {
    withFunctionError,
};
