import { serve } from "https://deno.land/std/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js";

serve(async (req) => {
  try {
    // --------------------------------------------------
    // SUPABASE CLIENT (SERVICE ROLE)
    // --------------------------------------------------
    const supabase = createClient(
      Deno.env.get("SB_URL")!,
      Deno.env.get("SB_SERVICE_ROLE_KEY")!
    );

    // --------------------------------------------------
    // OPTIONAL AUTH (GUEST MODE SUPPORTED)
    // --------------------------------------------------
    let userId: string | null = null;
    const authHeader = req.headers.get("authorization");

    if (authHeader && authHeader.startsWith("Bearer ")) {
      const token = authHeader.replace("Bearer ", "");
      const { data } = await supabase.auth.getUser(token);
      userId = data.user?.id ?? null;
    }

    // --------------------------------------------------
    // SAFE BODY PARSING (JSON + FORM-DATA)
    // --------------------------------------------------
    let text: string | null = null;
    let file: File | null = null;

    const contentType = req.headers.get("content-type") ?? "";

    if (contentType.includes("application/json")) {
      const body = await req.json();
      text = body?.text ?? null;
    }

    if (contentType.includes("multipart/form-data")) {
      const formData = await req.formData();
      text = formData.get("text")?.toString() ?? null;
      file = formData.get("file") as File | null;
    }

    if (!text && !file) {
      return new Response(
        JSON.stringify({ error: "No input provided" }),
        { status: 400 }
      );
    }

    // --------------------------------------------------
    // BUILD GEMINI INPUT PARTS
    // --------------------------------------------------
    const parts: any[] = [];

    if (text) {
      parts.push({ text });
    }

    if (file) {
      const buffer = new Uint8Array(await file.arrayBuffer());
      const base64 = btoa(String.fromCharCode(...buffer));

      parts.push({
        inlineData: {
          mimeType: file.type,
          data: base64,
        },
      });
    }

    // --------------------------------------------------
    // STEP A: LANGUAGE + GENERIC NEWS QUERY
    // --------------------------------------------------
    const langPrompt = `
You extract SEARCH QUERIES for NEWS verification.

RULES:
- Query must work for Google News
- Focus on real-world events, people, policies, places
- NO developer or abstract terms
- No country bias unless explicitly stated
- MAX 10 words

TASK:
1. Detect the language
2. Translate the claim to English
3. Produce ONE concise news search query

Return ONLY JSON:
{
  "detected_lang": "Language",
  "search_query": "news search phrase"
}
`;

    const langRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${Deno.env.get(
        "GEMINI_API_KEY"
      )}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: langPrompt }, ...parts] }],
        }),
      }
    );

    const langJson = await langRes.json();
    const langText =
      langJson?.candidates?.[0]?.content?.parts?.[0]?.text ?? "{}";

    const langData = JSON.parse(
      langText.replace(/```json|```/g, "").trim()
    );

    // --------------------------------------------------
    // STEP B: GLOBAL GOOGLE NEWS SEARCH
    // --------------------------------------------------
    const searchUrl = `https://www.googleapis.com/customsearch/v1?key=${Deno.env.get(
      "SEARCH_KEY"
    )}&cx=${Deno.env.get("SEARCH_CX")}&q=${encodeURIComponent(
      langData.search_query
    )}&sort=date`;

    const searchRes = await fetch(searchUrl);
    const searchJson = await searchRes.json();

    const liveLinks =
      searchJson.items?.slice(0, 5).map((i: any) => ({
        title: i.title,
        link: i.link,
        snippet: i.snippet,
      })) ?? [];

    // --------------------------------------------------
    // STEP C: NEWS-FOCUSED FORENSIC SUMMARY
    // --------------------------------------------------
    const analysisPrompt = `
You are a forensic fact-checking AI.

TASKS:
1. Read the news evidence
2. Determine whether the claim is TRUE, FALSE, or MISLEADING
3. Summarize the CURRENT NEWS CONSENSUS

STRICT RULES:
- Output ONLY valid JSON
- NO markdown outside the JSON field
- NO speculation
- NO extra text

JSON SCHEMA (ALL REQUIRED):
{
  "trust_score": number,
  "bias_level": "Left" | "Center" | "Right" | "Neutral",
  "sentiment": string,
  "source_count": number,
  "report_markdown": string
}

Claim:
"${text}"

Evidence:
${JSON.stringify(liveLinks)}
`;

    const analysisRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${Deno.env.get(
        "GEMINI_API_KEY"
      )}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: analysisPrompt }, ...parts] }],
        }),
      }
    );

    const analysisJson = await analysisRes.json();
    const analysisText =
      analysisJson?.candidates?.[0]?.content?.parts?.[0]?.text ?? "{}";

    let finalData: any;

    try {
      finalData = JSON.parse(
        analysisText.replace(/```json|```/g, "").trim()
      );
    } catch {
      finalData = {
        trust_score: 50,
        bias_level: "Neutral",
        sentiment: "Unclear",
        source_count: liveLinks.length,
        report_markdown: analysisText,
      };
    }

    // --------------------------------------------------
    // SAVE TO HISTORY (IF LOGGED IN)
    // --------------------------------------------------
    if (userId) {
      await supabase.from("analyses").insert({
        user_id: userId,
        input_type: file ? "file" : "text",
        input_content: text ?? "[binary]",
        trust_score: finalData.trust_score,
        bias_level: finalData.bias_level,
        report_markdown: finalData.report_markdown,
      });
    }

    // --------------------------------------------------
    // FINAL RESPONSE
    // --------------------------------------------------
    return new Response(
      JSON.stringify({
        metrics: finalData,
        links: liveLinks,
        detected_lang: langData.detected_lang,
      }),
      { headers: { "Content-Type": "application/json" } }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({
        error: String(err),
        status: "analysis_failed",
      }),
      { status: 500 }
    );
  }
});
