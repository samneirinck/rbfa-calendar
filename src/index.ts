import { WorkerEntrypoint } from "cloudflare:workers";

interface MatchDetail {
  readonly id: string;
  readonly startTime: string;
  readonly channel: string;
  readonly homeTeam: MatchDetailTeam;
  readonly awayTeam: MatchDetailTeam;
  readonly outcome: MatchDetailOutcome;
  readonly series: MatchSeries;
  readonly officials: MatchDetailOfficial[];
  readonly showScore: boolean;
  readonly state: string;
  readonly startDateTimeInThePassed: boolean;
  readonly ageGroup: string;
}

interface MatchDetailWithLocation extends MatchDetail {
  readonly location: MatchLocation;
}

interface MatchLocation {
  readonly id: string;
  readonly name: string;
  readonly city: string;
  readonly postalCode: string;
  readonly address: string;
  readonly pitchCode: string;
  readonly synthetic: boolean;
}

interface MatchDetailTeam {
  readonly id: string;
  readonly name: string;
  readonly clubId: string;
  readonly logo: string;
}

interface MatchDetailOutcome {
  readonly status: string;
  readonly homeTeamGoals: number;
  readonly awayTeamGoals: number;
}

interface MatchDetailOfficial {
  readonly lastName: string;
  readonly firstName: string;
  readonly status: string;
  readonly personAssigned: boolean;
}

interface MatchSeries {
  readonly id: string;
  readonly name: string;
}
interface TeamCalendarResponse {
  readonly data: {
    readonly teamCalendar: MatchDetail[];
  };
}

interface MatchDetailResponse {
  readonly data: {
    readonly matchDetail: MatchDetailWithLocation;
  };
}

function parsePathParam(request: Request): Response | number {
  const url = new URL(request.url);
  const id = parseInt(url.pathname.substring(1), 10);
  if (!id) {
    return new Response("Not found", {
      status: 404,
    });
  }
  return id;
}

async function graphql<T>(body: any): Promise<T | Response> {
  const response = await fetch("https://www.rbfa.be/graphql", {
    method: "POST",
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:157.0) Gecko/20100101 Firefox/157.0",
      "Accept-Language": "nl,en-US;q=0.9,en;q=0.8",
      "Accept-Encoding": "gzip",
      Accept: "*/*",
      Origin: "https://www.rbfa.be",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  // RBFA can return an HTML denial page with HTTP 200.
  if (!response.ok || !response.headers.get("content-type")?.includes("json")) {
    return new Response("RBFA data is temporarily unavailable", { status: 502 });
  }
  return response.json<T>();
}
export class MatchDetails extends WorkerEntrypoint {
  async fetch(request: Request): Promise<Response> {
    const matchId = parsePathParam(request);
    if (matchId instanceof Response) return matchId;

    const matchDetails = await graphql<MatchDetailResponse>({
      operationName: "GetMatchDetail",
      variables: {
        matchId: String(matchId),
        language: "nl",
      },
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash:
            "e4194e20528d04a046bd71ea20a044dbd445144b1104f5e6f5992cfdcf43a793",
        },
      },
    });
    if (matchDetails instanceof Response) return matchDetails;
    return new Response(
      JSON.stringify(matchDetails.data.matchDetail.location),
      {
        headers: {
          "Cache-Control": `public, max-age=${7 * 24 * 60 * 60}`,
        },
      },
    );
  }
}

export default {
  async fetch(request: Request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const teamId = parsePathParam(request);
    if (teamId instanceof Response) return teamId;

    const headers = new Headers();
    headers.set("Content-Type", "text/calendar");
    headers.set("Cache-Control", `public, max-age=${60 * 60}`);

    const teamCalendar = await graphql<TeamCalendarResponse>({
      operationName: "GetTeamCalendar",
      variables: {
        teamId: String(teamId),
        language: "nl",
      },
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash:
            "5cc5fac5f4819eb5aba7e1961e46bb61105a99f234141f0f862a344bdc17b164",
        },
      },
    });

    if (teamCalendar instanceof Response) return teamCalendar;

    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:RBFACALSYNC"];

    function toDtString(date: Date) {
      return `${date.toISOString().replaceAll("-", "").replaceAll(":", "").split(".")[0]}`;
    }
    const escapeText = (s: string) =>
      s
        .replace(/\\/g, "\\\\")
        .replace(/;/g, "\\;")
        .replace(/,/g, "\\,")
        .replace(/\r?\n/g, "\\n");

    function foldLine(rawLine: string) {
      const line = escapeText(rawLine);
      const MAX = 75;
      let result = "";
      let count = 0;

      for (const char of line) {
        // Octets, not characters: UTF-8 chars can be 1–4 bytes
        const octets =
          char.charCodeAt(0) < 128 ? 1 : new TextEncoder().encode(char).length;

        if (count + octets > MAX) {
          result += "\r\n "; // fold: CRLF + single space
          count = 1; // the leading space counts as 1 octet
        }
        result += char;
        count += octets;
      }
      return result;
    }

    for (const match of teamCalendar.data.teamCalendar) {
      const start = new Date(match.startTime);
      const end = new Date(start.getTime() + 2 * 60 * 60 * 1000);
      const teamLocationRequest = new Request(
        `${url.protocol}//${url.hostname}:${url.port}/${match.id}`,
      );

      const locationResponse =
        await ctx.exports.MatchDetails.fetch(teamLocationRequest);
      if (!locationResponse.ok) return locationResponse;
      const location = await locationResponse.json<MatchLocation | null>();
      lines.push("BEGIN:VEVENT");
      lines.push(`UID:${match.id}`);
      lines.push("DTSTAMP:20260101T120000");
      lines.push(`DTSTART:${toDtString(start)}`);
      lines.push(`DTEND:${toDtString(end)}`);
      lines.push(`SUMMARY:${match.homeTeam.name} - ${match.awayTeam.name}`);
      lines.push(`DESCRIPTION:${match.series.name}`);
      if (location) {
        lines.push(
          foldLine(
            `LOCATION:${location.address}, ${location.postalCode} ${location.city}`,
          ),
        );
      }
      lines.push(`URL:https://www.rbfa.be/nl/wedstrijd/${match.id}`);
      lines.push("END:VEVENT");
    }

    lines.push("END:VCALENDAR");

    return new Response(lines.join("\r\n"), {
      headers,
    });
  },
} satisfies ExportedHandler<Env>;
