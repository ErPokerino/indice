import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

type DraftNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: DraftNode[];
};

const PLACEHOLDER = /(\[DA COMPLETARE:[^\]\n]+\])/g;
const INLINE_HEADING = /(^|[.!?][ \t]+)(Parti e premesse|Premesse|Art\.?[ \t]+\d{1,3}(?:[.-]\d+)?[ \t]*[·–—-][ \t]*[^:\r\n.!?]{2,100}):[ \t]+/gim;

export function formatDraftLayout(content: string) {
  // Keep existing Markdown sections or code blocks as authored.
  if (/^ {0,3}(?:#{1,6}[ \t]+|`{3,}|~{3,})/m.test(content)) return content;
  return content.replace(INLINE_HEADING, (_, previous: string, label: string) =>
    (previous ? previous.trimEnd() + "\n\n" : "") + "## " + label + ":\n\n",
  );
}

function markFields() {
  return (tree: DraftNode) => {
    function visit(node: DraftNode): void {
      if (!node.children || node.tagName === "code" || node.tagName === "pre") return;
      node.children = node.children.flatMap((child) => {
        if (child.type === "text" && child.value) {
          return child.value.split(PLACEHOLDER).filter(Boolean).map((value) =>
            value.startsWith("[DA COMPLETARE:")
              ? { type: "element", tagName: "mark", properties: { className: ["draft-field"] }, children: [{ type: "text", value }] }
              : { type: "text", value },
          );
        }
        visit(child);
        return [child];
      });
    }
    visit(tree);
  };
}

export function DraftMarkdown({ content }: { content: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={[markFields]}
      components={{
        img: ({ alt }) => <span>{alt}</span>,
        table: ({ children }) => <div className="table-scroll"><table>{children}</table></div>,
      }}
    >
      {content}
    </ReactMarkdown>
  );
}
