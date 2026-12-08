package main

import (
	"encoding/json"
	"log"
	"os"
	"slices"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

func main() {
	var titles []string
	if err := json.NewDecoder(os.Stdin).Decode(&titles); err != nil {
		log.Fatal(err)
	}
	c := collate.New(language.Und, collate.IgnoreCase)
	slices.SortStableFunc(titles, c.CompareString)
	if err := json.NewEncoder(os.Stdout).Encode(titles); err != nil {
		log.Fatal(err)
	}
}
