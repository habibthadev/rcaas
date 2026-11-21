export interface Snippet {
  id: string;
  label: string;
  lang: string;
  code: string;
}

const QUERY = 'count=100&format=oklch&hueMin=140&hueMax=170';

/** Highlighted once at build time by scripts/build-assets.ts. */
export const HOME_SNIPPETS: Snippet[] = [
  {
    id: 'curl',
    label: 'curl',
    lang: 'bash',
    code: `curl "https://your-host/v1/colors?${QUERY}"`,
  },
  {
    id: 'js',
    label: 'JavaScript',
    lang: 'javascript',
    code: `const res = await fetch('https://your-host/v1/colors?${QUERY}');
const { data } = await res.json();

console.log(data.map((color) => color.value));`,
  },
  {
    id: 'python',
    label: 'Python',
    lang: 'python',
    code: `import requests

res = requests.get("https://your-host/v1/colors?${QUERY}")
colors = [c["value"] for c in res.json()["data"]]`,
  },
  {
    id: 'go',
    label: 'Go',
    lang: 'go',
    code: `res, err := http.Get("https://your-host/v1/colors?${QUERY}")
if err != nil {
	log.Fatal(err)
}
defer res.Body.Close()

var body struct {
	Data []struct{ Value string \`json:"value"\` } \`json:"data"\`
}
json.NewDecoder(res.Body).Decode(&body)`,
  },
];

export const HOME_REQUEST = `/v1/colors?${QUERY}&seed=mosaic`;
