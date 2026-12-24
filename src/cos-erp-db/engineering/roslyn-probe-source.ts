/** Fixed Roslyn probe bundled with COS. It never loads customer assemblies or executes customer code. */
export const roslynProbeSource = String.raw`#nullable enable
using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.Text.Json;
using System.Security.Cryptography;
using System.Text;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Operations;

record Source(string Path, string Text);
record Query(Source[] Sources, string[] Symbols, string[] Types, bool Usages, int Limit, string[] ReferenceFiles, string[] Defines, string[] ReviewPaths, int ReviewLimit, string LanguageVersion);
static class Probe
{
    static readonly SymbolDisplayFormat Format = new SymbolDisplayFormat(
        typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameAndContainingTypesAndNamespaces,
        genericsOptions: SymbolDisplayGenericsOptions.IncludeTypeParameters,
        memberOptions: SymbolDisplayMemberOptions.IncludeContainingType | SymbolDisplayMemberOptions.IncludeType |
            SymbolDisplayMemberOptions.IncludeModifiers | SymbolDisplayMemberOptions.IncludeParameters,
        parameterOptions: SymbolDisplayParameterOptions.IncludeType | SymbolDisplayParameterOptions.IncludeName |
            SymbolDisplayParameterOptions.IncludeParamsRefOut | SymbolDisplayParameterOptions.IncludeDefaultValue,
        miscellaneousOptions: SymbolDisplayMiscellaneousOptions.UseSpecialTypes);

    static string TypeName(INamedTypeSymbol type) => type.ContainingType != null
        ? TypeName(type.ContainingType) + "." + type.Name
        : (type.ContainingNamespace.IsGlobalNamespace ? "" : type.ContainingNamespace.ToDisplayString() + ".") + type.Name;
    static string FullName(ISymbol symbol) => symbol is INamedTypeSymbol type
        ? TypeName(type)
        : (symbol.ContainingType == null ? "" : TypeName(symbol.ContainingType) + ".") + symbol.Name;

    static bool Matches(ISymbol symbol, string[] names) => names.Any(name =>
        name == symbol.Name || name == FullName(symbol) ||
        (symbol.ContainingType != null && name == symbol.ContainingType.Name + "." + symbol.Name));

    static string Short(string value, int max) => value.Length <= max ? value : value.Substring(0, max) + "…";

    static object? Anchor(Location? location)
    {
        if (location == null || !location.IsInSource) return null;
        var span = location.GetLineSpan();
        return new { path = span.Path, line = span.StartLinePosition.Line + 1, column = span.StartLinePosition.Character + 1 };
    }

    static object Describe(ISymbol symbol) => new {
        name = symbol.Name, kind = symbol.Kind.ToString(), owner = symbol.ContainingType?.ToDisplayString(),
        signature = Short(symbol.ToDisplayString(Format), 500), accessibility = symbol.DeclaredAccessibility.ToString(),
        isStatic = symbol.IsStatic, symbolId = Short(symbol.OriginalDefinition.GetDocumentationCommentId() ?? FullName(symbol), 500),
        declaration = Anchor(symbol.Locations.FirstOrDefault(l => l.IsInSource))
    };

    static string? DeclaredName(SyntaxNode node) => node switch {
        BaseTypeDeclarationSyntax t => t.Identifier.ValueText,
        DelegateDeclarationSyntax d => d.Identifier.ValueText,
        MethodDeclarationSyntax m => m.Identifier.ValueText,
        PropertyDeclarationSyntax p => p.Identifier.ValueText,
        EventDeclarationSyntax e => e.Identifier.ValueText,
        VariableDeclaratorSyntax v when v.Parent?.Parent is FieldDeclarationSyntax or EventFieldDeclarationSyntax => v.Identifier.ValueText,
        _ => null
    };

    static bool IsSqlType(INamedTypeSymbol? type) => type != null &&
        !type.Locations.Any(l => l.IsInSource) &&
        (type.ContainingAssembly.Name is "System.Data" or "System.Data.SqlClient" or "Microsoft.Data.SqlClient" or "System.Data.Common") &&
        (type.ContainingNamespace.ToDisplayString() is "System.Data.SqlClient" or "Microsoft.Data.SqlClient") &&
        (type.Name is "SqlCommand" or "SqlConnection" or "SqlDataAdapter" or "SqlBulkCopy");

    static bool IsNativeDataApi(IMethodSymbol? method) => method != null &&
        method.ContainingNamespace.ToDisplayString().StartsWith("LinkQ.", StringComparison.Ordinal) &&
        (method.ContainingType.Name is "DataTool" or "SQLExec");

    static bool IsSqlText(string value) => System.Text.RegularExpressions.Regex.IsMatch(value,
        @"^\s*(?:(?:SELECT|WITH|INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP|DECLARE|EXEC(?:UTE)?)\s+)",
        System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.CultureInvariant);

    // Very narrow local-flow case. More complex dataflow remains a candidate
    // for source review, not proof that a dynamic SQL string is safe.
    static string? InlineSqlArgument(ExpressionSyntax expression, InvocationExpressionSyntax call, SemanticModel model)
    {
        if (model.GetConstantValue(expression) is { HasValue: true, Value: string text }) return IsSqlText(text) ? text : null;
        if (model.GetSymbolInfo(expression).Symbol is not ILocalSymbol local) return null;
        var statement = call.Ancestors().OfType<StatementSyntax>().FirstOrDefault();
        if (statement?.Parent is not BlockSyntax block) return null;
        int index = block.Statements.IndexOf(statement);
        if (index <= 0 || block.Statements[index - 1] is not LocalDeclarationStatementSyntax declaration) return null;
        foreach (var v in declaration.Declaration.Variables)
            if (SymbolEqualityComparer.Default.Equals(model.GetDeclaredSymbol(v), local) &&
                v.Initializer != null && model.GetConstantValue(v.Initializer.Value) is { HasValue: true, Value: string initial } && IsSqlText(initial)) return initial;
        return null;
    }

    static bool PureCondition(IOperation? operation) => operation switch {
        ILocalReferenceOperation local => local.Local.RefKind == RefKind.None && local.Type?.SpecialType != SpecialType.None,
        IParameterReferenceOperation parameter => parameter.Parameter.RefKind == RefKind.None && parameter.Type?.SpecialType != SpecialType.None,
        ILiteralOperation => true,
        IConversionOperation conversion => conversion.OperatorMethod == null && !conversion.Conversion.IsUserDefined && PureCondition(conversion.Operand),
        IUnaryOperation unary => unary.OperatorMethod == null && unary.OperatorKind == UnaryOperatorKind.Not && PureCondition(unary.Operand),
        IBinaryOperation binary => binary.OperatorMethod == null && binary.OperatorKind is
            BinaryOperatorKind.Equals or BinaryOperatorKind.NotEquals or BinaryOperatorKind.ConditionalAnd or BinaryOperatorKind.ConditionalOr
            && PureCondition(binary.LeftOperand) && PureCondition(binary.RightOperand),
        _ => false
    };

    static bool Exits(StatementSyntax statement) => statement is ReturnStatementSyntax or ThrowStatementSyntax ||
        statement is BlockSyntax block && block.Statements.Count == 1 && Exits(block.Statements[0]);

    static readonly HashSet<string> BusinessFields = new(StringComparer.OrdinalIgnoreCase) {
        "Ma_DvCs", "Ma_Tk", "Ma_Ct", "Ma_Kho", "Ma_May", "Ma_CongDoan", "Ma_NganHang", "So_Tk", "So_TaiKhoan", "Ma_NhaMay"
    };

    static string? BusinessField(ExpressionSyntax expression) => expression switch {
        IdentifierNameSyntax identifier when BusinessFields.Contains(identifier.Identifier.ValueText) => identifier.Identifier.ValueText,
        MemberAccessExpressionSyntax access when BusinessFields.Contains(access.Name.Identifier.ValueText) => access.Name.Identifier.ValueText,
        ElementAccessExpressionSyntax index when index.ArgumentList.Arguments.Count == 1 &&
            index.ArgumentList.Arguments[0].Expression is LiteralExpressionSyntax literal &&
            literal.IsKind(SyntaxKind.StringLiteralExpression) && BusinessFields.Contains(literal.Token.ValueText) => literal.Token.ValueText,
        _ => null
    };

    static IEnumerable<object> AuditTree(SyntaxTree tree, SemanticModel model)
    {
        object Finding(string kind, SyntaxNode node, string detail, string evidenceLevel, string? api = null, string? context = null) => new {
            kind, at = Anchor(node.GetLocation()), detail,
            evidenceLevel, api,
            member = (node is MethodDeclarationSyntax method ? model.GetDeclaredSymbol(method) : model.GetEnclosingSymbol(node.SpanStart))?.ToDisplayString(Format),
            fingerprint = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(kind + "\0" + api + "\0" + context + "\0" +
                (model.GetEnclosingSymbol(node.SpanStart)?.GetDocumentationCommentId() ?? "") + "\0" +
                string.Join("\u001f", node.DescendantTokens().Select(t => t.Text))))).ToLowerInvariant()
        };

        foreach (var node in tree.GetRoot().DescendantNodes())
        {
            if (node is ObjectCreationExpressionSyntax or ImplicitObjectCreationExpressionSyntax)
            {
                if (model.GetSymbolInfo(node).Symbol is IMethodSymbol ctor && IsSqlType(ctor.ContainingType))
                    yield return Finding("direct_ado_net", node, ctor.ContainingType.ToDisplayString() + " construction; review native data boundary.", "resolved_symbol", FullName(ctor.ContainingType));
            }
            if (node is InvocationExpressionSyntax factory && model.GetSymbolInfo(factory).Symbol is IMethodSymbol factoryMethod &&
                IsSqlType(factoryMethod.ContainingType) && factoryMethod.Name is "CreateCommand" or "ExecuteNonQuery" or "ExecuteReader" or "ExecuteScalar")
                yield return Finding("direct_ado_net_call", factory, factoryMethod.ContainingType.ToDisplayString() + "." + factoryMethod.Name + "; review native data boundary.", "resolved_symbol", FullName(factoryMethod));
            if (node is AssignmentExpressionSyntax assignment &&
                model.GetSymbolInfo(assignment.Left).Symbol is IPropertySymbol property && IsSqlType(property.ContainingType) && property.Name == "CommandText")
                yield return Finding("ado_command_text", assignment, "ADO.NET CommandText assignment; review command type and SQL boundary.", "resolved_symbol", FullName(property));
            if (node is InvocationExpressionSyntax call && model.GetSymbolInfo(call).Symbol is IMethodSymbol api && IsNativeDataApi(api))
            {
                var sql = call.ArgumentList.Arguments.Select(a => InlineSqlArgument(a.Expression,call,model)).Where(s => s != null).ToArray();
                if (sql.Length > 0)
                    yield return Finding("raw_sql_argument", call, api.ToDisplayString(Format) + " receives inline SQL text or a preceding local SQL initializer; verify actual dataflow and native reuse.", "resolved_symbol_and_constant_or_local", FullName(api), JsonSerializer.Serialize(sql));
            }
            if (node is InvocationExpressionSyntax dynamicCall && model.GetOperation(dynamicCall) is IDynamicInvocationOperation)
                yield return Finding("dynamic_call_candidate", dynamicCall, "Dynamic call cannot be fully bound in this snapshot; verify actual runtime target.", "dynamic_binding");
            if (node is BlockSyntax block)
            {
                for (int i = 0; i + 1 < block.Statements.Count; i++)
                {
                    if (block.Statements[i] is IfStatementSyntax first && first.Else == null && Exits(first.Statement)
                        && block.Statements[i + 1] is IfStatementSyntax second
                        && SyntaxFactory.AreEquivalent(first.Condition, second.Condition)
                        && PureCondition(model.GetOperation(first.Condition)))
                        yield return Finding("repeated_exit_guard", second, "Same pure condition immediately follows an exiting guard; verify whether second guard is redundant.", "bounded_control_flow");
                }
            }
            if (node is BinaryExpressionSyntax comparison &&
                (comparison.IsKind(SyntaxKind.EqualsExpression) || comparison.IsKind(SyntaxKind.NotEqualsExpression)))
            {
                foreach (var pair in new[] { (comparison.Left, comparison.Right), (comparison.Right, comparison.Left) })
                {
                    var field = BusinessField(pair.Item1);
                    if (field != null && model.GetConstantValue(pair.Item2) is { HasValue: true, Value: string text } && !string.IsNullOrWhiteSpace(text))
                    {
                        // Do not return the literal itself: it may be an account or customer identifier.
                        yield return Finding("business_literal_candidate", comparison, field + " compared with a fixed nonempty string; check configuration and business requirement.", "syntax_and_constant");
                        break;
                    }
                }
            }
            if (node is MethodDeclarationSyntax method && model.GetDeclaredSymbol(method) is IMethodSymbol symbol)
            {
                var branches = method.DescendantNodes(n => n == method || n is not LocalFunctionStatementSyntax && n is not AnonymousFunctionExpressionSyntax)
                    .Count(n => n is IfStatementSyntax or ForStatementSyntax or ForEachStatementSyntax or WhileStatementSyntax or DoStatementSyntax
                        or CatchClauseSyntax or ConditionalExpressionSyntax or CaseSwitchLabelSyntax or SwitchExpressionArmSyntax);
                if (branches >= 15)
                    yield return Finding("complexity_candidate", method, "Method has " + branches + " counted branching constructs; inspect responsibility and existing native lifecycle, not line count.", "syntax_metric");
                if (symbol.DeclaredAccessibility != Accessibility.Private) continue;
                ExpressionSyntax? expression = method.ExpressionBody?.Expression;
                if (method.Body?.Statements.Count == 1)
                    expression = method.Body.Statements[0] switch { ReturnStatementSyntax r => r.Expression, ExpressionStatementSyntax e => e.Expression, _ => null };
                if (expression is InvocationExpressionSyntax invocation && model.GetOperation(invocation) is IInvocationOperation operation &&
                    operation.TargetMethod.ContainingNamespace.ToDisplayString().StartsWith("LinkQ.", StringComparison.Ordinal) &&
                    !SymbolEqualityComparer.Default.Equals(operation.TargetMethod.ContainingType, symbol.ContainingType) &&
                    SymbolEqualityComparer.Default.Equals(operation.TargetMethod.ReturnType, symbol.ReturnType) &&
                    operation.Arguments.Length == symbol.Parameters.Length &&
                    operation.Arguments.Select((a, i) => a.ArgumentKind == ArgumentKind.Explicit &&
                        a.Value is IParameterReferenceOperation p && SymbolEqualityComparer.Default.Equals(p.Parameter, symbol.Parameters[i]) &&
                        a.Parameter?.Ordinal == i && a.Parameter.RefKind == p.Parameter.RefKind && a.InConversion.IsIdentity && a.OutConversion.IsIdentity).All(x => x))
                    yield return Finding("native_forwarder_candidate", method, "Private method only forwards matching arguments to " + operation.TargetMethod.ToDisplayString(Format) + "; inspect callers before removing.", "resolved_symbol");
            }
        }
        foreach (var diagnostic in model.GetDiagnostics().Where(d => d.Id is "CS0162" or "CS0219"))
        {
            var location = diagnostic.Location;
            if (location.SourceTree != tree) continue;
            yield return new { kind = diagnostic.Id == "CS0162" ? "unreachable_statement" : "unused_local_candidate",
                at = Anchor(location), detail = diagnostic.Id + ": compiler diagnostic; confirm target defines and actual build.",
                evidenceLevel = "compiler_diagnostic", member = model.GetEnclosingSymbol(location.SourceSpan.Start)?.ToDisplayString(Format) };
        }
    }

    static void Main(string[] args)
    {
        var request = JsonSerializer.Deserialize<Query>(File.ReadAllText(args[0]),
            new JsonSerializerOptions { PropertyNameCaseInsensitive = true })!;
        var shortNames = request.Symbols.Concat(request.Types).Select(n => n.Split('.').Last()).ToHashSet(StringComparer.Ordinal);
        if (!LanguageVersionFacts.TryParse(request.LanguageVersion, out var languageVersion)) throw new ArgumentException("Unsupported C# language version.");
        var options = new CSharpParseOptions(languageVersion, preprocessorSymbols: request.Defines);
        var trees = request.Sources.Select(s => CSharpSyntaxTree.ParseText(s.Text, options, path: s.Path)).ToArray();
        // Framework metadata and explicitly staged local DLL metadata. No
        // customer assembly execution, MSBuild tasks, imports or generators.
        var framework = request.ReferenceFiles.Length > 0 ? request.ReferenceFiles : ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!).Split(Path.PathSeparator);
        var refs = framework
            .Where(p => !Path.GetFileName(p).StartsWith("Microsoft.CodeAnalysis", StringComparison.OrdinalIgnoreCase)
                && !Path.GetFileName(p).Equals("probe.dll", StringComparison.OrdinalIgnoreCase))
            .Select(p => MetadataReference.CreateFromFile(p));
        var compilation = CSharpCompilation.Create("CosSourceSnapshot", trees, refs,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
        // Diagnostic messages can contain customer literals. Return only IDs and source anchors.
        var diagnostics = compilation.GetDiagnostics().Where(d => d.Severity == DiagnosticSeverity.Error).ToArray();
        var semanticErrors = diagnostics.Length;
        var diagnosticSummary = diagnostics.GroupBy(d => d.Id).OrderByDescending(g => g.Count()).ThenBy(g => g.Key)
            .Take(20).Select(g => new { id = g.Key, count = g.Count(), at = Anchor(g.First().Location) }).ToArray();
        var declarations = new List<object>();
        var usages = new List<object>();
        var types = new List<object>();
        var review = new List<object>();
        int reviewCount = 0;
        int declarationCount = 0, usageCount = 0, unresolvedUsageCount = 0, typeCount = 0, memberCount = 0, returnedMembers = 0, syntaxErrors = 0;
        foreach (var tree in trees)
        {
            syntaxErrors += tree.GetDiagnostics().Count(d => d.Severity == DiagnosticSeverity.Error);
            var model = compilation.GetSemanticModel(tree);
            if (request.ReviewPaths.Contains(tree.FilePath, StringComparer.Ordinal))
                foreach (var finding in AuditTree(tree, model)) {
                    reviewCount++;
                    if (review.Count < request.ReviewLimit) review.Add(finding);
                }
            foreach (var node in tree.GetRoot().DescendantNodes())
            {
                var name = DeclaredName(node);
                if (name != null && shortNames.Contains(name))
                {
                    var symbol = model.GetDeclaredSymbol(node);
                    if (symbol != null && Matches(symbol, request.Symbols))
                    {
                        declarationCount++;
                        if (declarations.Count < request.Limit) declarations.Add(Describe(symbol));
                    }
                    if (symbol is INamedTypeSymbol type && Matches(type, request.Types))
                    {
                        // Partial types have several declarations but one symbol.
                        if (!SymbolEqualityComparer.Default.Equals(type, type.OriginalDefinition) ||
                            type.DeclaringSyntaxReferences.FirstOrDefault()?.SyntaxTree != tree ||
                            type.DeclaringSyntaxReferences.First().Span != node.Span) continue;
                        typeCount++;
                        if (types.Count >= Math.Min(request.Limit, 8)) continue;
                        var chain = new List<string>();
                        var members = new List<object>();
                        bool unresolvedBase = false;
                        for (INamedTypeSymbol? current = type; current != null; current = current.BaseType)
                        {
                            if (chain.Count >= 32 || current.TypeKind == TypeKind.Error) { unresolvedBase = true; break; }
                            chain.Add(current.ToDisplayString());
                            foreach (var member in current.GetMembers().Where(m => !m.IsImplicitlyDeclared &&
                                (m is IPropertySymbol or IFieldSymbol or IEventSymbol || m is IMethodSymbol method && method.MethodKind == MethodKind.Ordinary) &&
                                (request.Symbols.Length == 0 || Matches(m, request.Symbols)) &&
                                compilation.IsSymbolAccessibleWithin(m, type)))
                            {
                                memberCount++;
                                if (members.Count < Math.Min(request.Limit, 20)) { members.Add(Describe(member)); returnedMembers++; }
                            }
                        }
                        types.Add(new { type = Describe(type), baseChain = chain, unresolvedBase, members });
                    }
                }
                if (!request.Usages || node is not SimpleNameSyntax simple || !shortNames.Contains(simple.Identifier.ValueText)) continue;
                SyntaxNode expression = simple;
                if (simple.Parent is MemberAccessExpressionSyntax access && access.Name == simple) expression = access;
                if (expression.Parent is InvocationExpressionSyntax invocation && invocation.Expression == expression) expression = invocation;
                var info = model.GetSymbolInfo(expression);
                if (info.Symbol != null && Matches(info.Symbol, request.Symbols))
                {
                    usageCount++;
                    if (usages.Count < request.Limit) usages.Add(new { at = Anchor(simple.GetLocation()), symbol = Describe(info.Symbol) });
                }
                else if (info.Symbol == null && request.Symbols.Any(n => n.Split('.').Last() == simple.Identifier.ValueText))
                {
                    unresolvedUsageCount++;
                }
            }
        }
        Console.Write(JsonSerializer.Serialize(new {
            engine = typeof(CSharpCompilation).Assembly.GetName().Version?.ToString(),
            declarations, usages, types, declarationCount, usageCount, typeCount, memberCount, unresolvedUsageCount, syntaxErrors,
            semanticErrors, diagnosticSummary, languageVersion = options.LanguageVersion.ToDisplayString(),
            globalErrors = diagnostics.Count(d => !d.Location.IsInSource),
            reviewCoverage = trees.Where(t => request.ReviewPaths.Contains(t.FilePath,StringComparer.Ordinal))
                .Select(t => {
                    var inactive = t.GetRoot().DescendantTrivia(descendIntoTrivia:true).Where(x => x.IsKind(SyntaxKind.DisabledTextTrivia)).Select(x => x.ToFullString()).ToArray();
                    return new { path = t.FilePath, errors = diagnostics.Count(d => d.Location.SourceTree == t),
                        inactiveCodeHash = inactive.Length == 0 ? null : Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(inactive)))).ToLowerInvariant() };
                }).ToArray(),
            coverage = semanticErrors == 0 ? "supplied_snapshot_resolved" : "partial_unresolved",
            review, reviewCount, reviewTruncated = reviewCount > review.Count,
            truncated = declarationCount > declarations.Count || usageCount > usages.Count || typeCount > types.Count
                || memberCount > returnedMembers
        }));
    }
}
`;
